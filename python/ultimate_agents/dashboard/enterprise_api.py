"""Authenticated HTTP surface for the enterprise governance control plane.

All routes live under ``/dashboard/api/enterprise`` and use the same Bearer
session gate as the rest of the Dashboard API.  Directory-user sessions are
then authorized by the service layer with project-scoped permissions; the
environment owner keeps full access.  Request bodies are bounded and parsed
strictly, errors are structured and log-safe, and state-changing calls become
durable audit events.
"""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from fastapi import APIRouter, FastAPI, Request
from fastapi.responses import JSONResponse

from ultimate_agents.enterprise.base import (
    ConflictError,
    EnterpriseError,
    ValidationError,
)
from ultimate_agents.enterprise.route_policy import ENTERPRISE_PREFIX
from ultimate_agents.runtime_state import RecordConflictError

logger = logging.getLogger(__name__)

MAX_ENTERPRISE_BODY_BYTES = 384 * 1024
_NO_STORE_HEADERS = {
    "Cache-Control": "no-store",
    "Pragma": "no-cache",
    "X-Content-Type-Options": "nosniff",
}


@dataclass
class _Context:
    services: Any
    actor: Any


@dataclass
class _Result:
    payload: Any
    status_code: int = 200


async def _read_json_object(request: Request, *, allow_empty: bool = False) -> dict[str, Any]:
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > MAX_ENTERPRISE_BODY_BYTES:
            raise EnterpriseError(
                "payload_too_large",
                f"Request body exceeds {MAX_ENTERPRISE_BODY_BYTES} bytes",
                status_code=413,
            )
        chunks.append(chunk)
    raw = b"".join(chunks)
    if not raw.strip():
        if allow_empty:
            return {}
        raise ValidationError("Request body must be a JSON object", code="invalid_request")
    try:
        payload = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise ValidationError("Request body must be valid JSON", code="invalid_request")
    if not isinstance(payload, dict):
        raise ValidationError("Request body must be a JSON object", code="invalid_request")
    return payload


def _reject_unknown(body: dict[str, Any], allowed: set[str]) -> None:
    unknown = sorted(set(body) - allowed)
    if unknown:
        raise ValidationError(
            f"Unknown field(s): {', '.join(unknown[:5])}",
            code="unknown_field",
            details={"fields": unknown[:10]},
        )


def _query_int(request: Request, name: str, default: int, minimum: int, maximum: int) -> int:
    raw = request.query_params.get(name)
    if raw is None or raw == "":
        return default
    try:
        value = int(raw)
    except ValueError:
        raise ValidationError(f"{name} must be an integer", code="invalid_query")
    if not minimum <= value <= maximum:
        raise ValidationError(
            f"{name} must be between {minimum} and {maximum}", code="invalid_query"
        )
    return value


def _path_text(request: Request, name: str) -> str:
    value = request.path_params.get(name)
    if not isinstance(value, str) or not value:
        raise ValidationError(f"{name} is required", code="invalid_path")
    return value


def _request_bearer(request: Request) -> str | None:
    header = request.headers.get("authorization", "")
    if header[:7].lower() != "bearer ":
        return None
    token = header[7:].strip()
    return token or None


def _error_response(exc: EnterpriseError) -> JSONResponse:
    return JSONResponse(exc.to_dict(), status_code=exc.status_code, headers=_NO_STORE_HEADERS)


def _success(payload: Any, status_code: int = 200) -> JSONResponse:
    return JSONResponse(payload, status_code=status_code, headers=_NO_STORE_HEADERS)


async def _call(function: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
    return await asyncio.to_thread(function, *args, **kwargs)


def mount_enterprise_router(
    app: FastAPI,
    *,
    get_services: Callable[[], Any],
) -> None:
    """Attach the enterprise router while keeping the app's flat route table."""

    router = APIRouter(prefix=ENTERPRISE_PREFIX, tags=["enterprise"])

    async def execute(
        request: Request, handler: Callable[[_Context], Awaitable[Any]]
    ) -> JSONResponse:
        auth_failure = request.app.state.dashboard_auth_check(request)
        if auth_failure is not None:
            return auth_failure
        try:
            services = get_services()
        except Exception:
            logger.exception("Enterprise governance services are unavailable")
            return _error_response(
                EnterpriseError(
                    "enterprise_unavailable",
                    "Enterprise governance is unavailable",
                    status_code=503,
                )
            )
        principal = getattr(request.state, "enterprise_principal", None)
        if principal is None:
            principal = services.owner()
        context = _Context(services=services, actor=principal)
        try:
            result = await handler(context)
        except EnterpriseError as exc:
            return _error_response(exc)
        except RecordConflictError:
            return _error_response(
                ConflictError(
                    "The record changed concurrently; reload and try again", code="conflict"
                )
            )
        except Exception:
            logger.exception(
                "Enterprise API request failed: %s %s", request.method, request.url.path
            )
            return _error_response(
                EnterpriseError(
                    "enterprise_internal_error",
                    "Enterprise governance could not complete the request",
                    status_code=500,
                )
            )
        if isinstance(result, _Result):
            return _success(result.payload, result.status_code)
        return _success(result)

    # ── Identity ──────────────────────────────────────────────────────

    @router.get("/me")
    async def enterprise_me(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> dict[str, Any]:
            return {
                "principal": ctx.services.access.serialize_principal(ctx.actor),
                "auth_mode": "owner" if ctx.actor.is_owner else "rbac",
            }

        return await execute(request, handle)

    # ── Access control ────────────────────────────────────────────────

    @router.get("/access/overview")
    async def access_overview(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            return await _call(ctx.services.access.overview, ctx.actor)

        return await execute(request, handle)

    @router.get("/access/users")
    async def access_list_users(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            return await _call(
                ctx.services.access.list_users,
                ctx.actor,
                limit=_query_int(request, "limit", 50, 1, 100),
                cursor=request.query_params.get("cursor", ""),
                query=request.query_params.get("q", ""),
                status=request.query_params.get("status", ""),
            )

        return await execute(request, handle)

    @router.post("/access/users")
    async def access_create_user(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            body = await _read_json_object(request)
            _reject_unknown(body, {"username", "display_name", "email", "password", "bindings"})
            result = await _call(
                ctx.services.access.create_user,
                ctx.actor,
                username=body.get("username"),
                display_name=body.get("display_name", ""),
                email=body.get("email", ""),
                password=body.get("password"),
                bindings=body.get("bindings"),
            )
            return _Result(result, 201)

        return await execute(request, handle)

    @router.get("/access/users/{username}")
    async def access_get_user(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            return await _call(
                ctx.services.access.get_user, ctx.actor, _path_text(request, "username")
            )

        return await execute(request, handle)

    @router.patch("/access/users/{username}")
    async def access_update_user(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            body = await _read_json_object(request)
            _reject_unknown(body, {"display_name", "email", "active", "bindings"})
            return await _call(
                ctx.services.access.update_user,
                ctx.actor,
                _path_text(request, "username"),
                display_name=body.get("display_name") if "display_name" in body else None,
                email=body.get("email") if "email" in body else None,
                active=body.get("active") if "active" in body else None,
                bindings=body.get("bindings") if "bindings" in body else None,
            )

        return await execute(request, handle)

    @router.post("/access/users/{username}/reset-password")
    async def access_reset_password(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            body = await _read_json_object(request, allow_empty=True)
            _reject_unknown(body, {"password"})
            return await _call(
                ctx.services.access.reset_password,
                ctx.actor,
                _path_text(request, "username"),
                password=body.get("password"),
            )

        return await execute(request, handle)

    @router.post("/access/users/{username}/revoke-sessions")
    async def access_revoke_sessions(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            body = await _read_json_object(request, allow_empty=True)
            _reject_unknown(body, set())
            return await _call(
                ctx.services.access.revoke_user_sessions, ctx.actor, _path_text(request, "username")
            )

        return await execute(request, handle)

    @router.post("/access/me/password")
    async def access_change_own_password(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            body = await _read_json_object(request)
            _reject_unknown(body, {"current_password", "new_password"})
            return await _call(
                ctx.services.access.change_own_password,
                ctx.actor,
                current_password=body.get("current_password"),
                new_password=body.get("new_password"),
                user_agent=request.headers.get("user-agent", ""),
                client_host=(request.client.host if request.client else ""),
            )

        return await execute(request, handle)

    @router.get("/access/sessions")
    async def access_list_sessions(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            return await _call(
                ctx.services.access.list_sessions,
                ctx.actor,
                username=request.query_params.get("username") or None,
                limit=_query_int(request, "limit", 50, 1, 100),
                cursor=request.query_params.get("cursor") or None,
                current_token=_request_bearer(request),
            )

        return await execute(request, handle)

    @router.delete("/access/sessions/{session_id}")
    async def access_revoke_session(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            return await _call(
                ctx.services.access.revoke_session,
                ctx.actor,
                _path_text(request, "session_id"),
            )

        return await execute(request, handle)

    @router.get("/access/roles")
    async def access_list_roles(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            return await _call(ctx.services.access.list_roles, ctx.actor)

        return await execute(request, handle)

    @router.post("/access/roles")
    async def access_create_role(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            body = await _read_json_object(request)
            _reject_unknown(body, {"name", "description", "permissions"})
            result = await _call(
                ctx.services.access.create_role,
                ctx.actor,
                name=body.get("name"),
                description=body.get("description", ""),
                permissions=body.get("permissions"),
            )
            return _Result(result, 201)

        return await execute(request, handle)

    @router.patch("/access/roles/{role_id}")
    async def access_update_role(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            body = await _read_json_object(request)
            _reject_unknown(body, {"name", "description", "permissions"})
            return await _call(
                ctx.services.access.update_role,
                ctx.actor,
                _path_text(request, "role_id"),
                name=body.get("name") if "name" in body else None,
                description=body.get("description") if "description" in body else None,
                permissions=body.get("permissions") if "permissions" in body else None,
            )

        return await execute(request, handle)

    @router.delete("/access/roles/{role_id}")
    async def access_delete_role(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            return await _call(
                ctx.services.access.delete_role, ctx.actor, _path_text(request, "role_id")
            )

        return await execute(request, handle)

    @router.get("/access/audit")
    async def access_audit(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            limit = _query_int(request, "limit", 50, 1, 200)
            await _call(
                ctx.services.access.require,
                ctx.actor,
                "audit.read",
                action="access.audit.list",
            )
            return await _call(
                ctx.services.audit.list,
                limit=limit,
                cursor=request.query_params.get("cursor", ""),
                action=request.query_params.get("action", ""),
                outcome=request.query_params.get("outcome", ""),
                actor=request.query_params.get("actor", ""),
                resource_type=request.query_params.get("resource_type", ""),
                resource_id=request.query_params.get("resource_id", ""),
                project_id=request.query_params.get("project_id", ""),
            )

        return await execute(request, handle)

    # ── Knowledge base ────────────────────────────────────────────────

    @router.get("/knowledge/overview")
    async def knowledge_overview(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            return await _call(ctx.services.knowledge.overview, ctx.actor)

        return await execute(request, handle)

    @router.get("/knowledge/entries")
    async def knowledge_list_entries(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            return await _call(
                ctx.services.knowledge.list_entries,
                ctx.actor,
                project_id=request.query_params.get("project_id") or None,
                status=request.query_params.get("status") or None,
                tag=request.query_params.get("tag") or None,
                query=request.query_params.get("q") or None,
                limit=_query_int(request, "limit", 50, 1, 200),
                cursor=request.query_params.get("cursor", ""),
            )

        return await execute(request, handle)

    @router.post("/knowledge/entries")
    async def knowledge_create_entry(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            body = await _read_json_object(request)
            _reject_unknown(
                body, {"project_id", "title", "summary", "content", "tags", "change_note"}
            )
            result = await _call(
                ctx.services.knowledge.create_entry,
                ctx.actor,
                project_id=body.get("project_id"),
                title=body.get("title"),
                summary=body.get("summary", ""),
                content=body.get("content"),
                tags=body.get("tags"),
                change_note=body.get("change_note", ""),
            )
            return _Result(result, 201)

        return await execute(request, handle)

    @router.get("/knowledge/entries/{entry_id}")
    async def knowledge_get_entry(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            return await _call(
                ctx.services.knowledge.get_entry, ctx.actor, _path_text(request, "entry_id")
            )

        return await execute(request, handle)

    @router.patch("/knowledge/entries/{entry_id}")
    async def knowledge_update_entry(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            body = await _read_json_object(request)
            _reject_unknown(
                body, {"title", "summary", "content", "tags", "change_note", "expected_version"}
            )
            return await _call(
                ctx.services.knowledge.update_entry,
                ctx.actor,
                _path_text(request, "entry_id"),
                title=body.get("title") if "title" in body else None,
                summary=body.get("summary") if "summary" in body else None,
                content=body.get("content") if "content" in body else None,
                tags=body.get("tags") if "tags" in body else None,
                change_note=body.get("change_note") if "change_note" in body else None,
                expected_version=body.get("expected_version"),
            )

        return await execute(request, handle)

    @router.delete("/knowledge/entries/{entry_id}")
    async def knowledge_delete_entry(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            return await _call(
                ctx.services.knowledge.delete_entry, ctx.actor, _path_text(request, "entry_id")
            )

        return await execute(request, handle)

    @router.post("/knowledge/entries/{entry_id}/submit")
    async def knowledge_submit_entry(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            body = await _read_json_object(request, allow_empty=True)
            _reject_unknown(body, {"expected_version"})
            return await _call(
                ctx.services.knowledge.submit_review,
                ctx.actor,
                _path_text(request, "entry_id"),
                expected_version=body.get("expected_version"),
            )

        return await execute(request, handle)

    @router.post("/knowledge/entries/{entry_id}/withdraw")
    async def knowledge_withdraw_entry(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            body = await _read_json_object(request, allow_empty=True)
            _reject_unknown(body, {"expected_version"})
            return await _call(
                ctx.services.knowledge.withdraw_review,
                ctx.actor,
                _path_text(request, "entry_id"),
                expected_version=body.get("expected_version"),
            )

        return await execute(request, handle)

    @router.post("/knowledge/entries/{entry_id}/review")
    async def knowledge_review_entry(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            body = await _read_json_object(request)
            _reject_unknown(body, {"decision", "note", "expected_version"})
            return await _call(
                ctx.services.knowledge.review_revision,
                ctx.actor,
                _path_text(request, "entry_id"),
                decision=body.get("decision"),
                note=body.get("note", ""),
                expected_version=body.get("expected_version"),
            )

        return await execute(request, handle)

    @router.post("/knowledge/entries/{entry_id}/publish")
    async def knowledge_publish_entry(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            body = await _read_json_object(request, allow_empty=True)
            _reject_unknown(body, {"expected_version"})
            return await _call(
                ctx.services.knowledge.publish_revision,
                ctx.actor,
                _path_text(request, "entry_id"),
                expected_version=body.get("expected_version"),
            )

        return await execute(request, handle)

    @router.post("/knowledge/entries/{entry_id}/archive")
    async def knowledge_archive_entry(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            body = await _read_json_object(request)
            _reject_unknown(body, {"reason", "expected_version"})
            return await _call(
                ctx.services.knowledge.archive_entry,
                ctx.actor,
                _path_text(request, "entry_id"),
                reason=body.get("reason"),
                expected_version=body.get("expected_version"),
            )

        return await execute(request, handle)

    @router.post("/knowledge/entries/{entry_id}/restore")
    async def knowledge_restore_entry(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            body = await _read_json_object(request, allow_empty=True)
            _reject_unknown(body, {"expected_version"})
            return await _call(
                ctx.services.knowledge.restore_entry,
                ctx.actor,
                _path_text(request, "entry_id"),
                expected_version=body.get("expected_version"),
            )

        return await execute(request, handle)

    @router.get("/knowledge/entries/{entry_id}/revisions")
    async def knowledge_list_revisions(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            return await _call(
                ctx.services.knowledge.list_revisions, ctx.actor, _path_text(request, "entry_id")
            )

        return await execute(request, handle)

    @router.get("/knowledge/entries/{entry_id}/revisions/{version}")
    async def knowledge_get_revision(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            raw_version = _path_text(request, "version")
            if not raw_version.isascii() or not raw_version.isdigit():
                raise ValidationError("version must be a positive integer", code="invalid_version")
            return await _call(
                ctx.services.knowledge.get_revision,
                ctx.actor,
                _path_text(request, "entry_id"),
                int(raw_version),
            )

        return await execute(request, handle)

    @router.get("/knowledge/search")
    async def knowledge_search(request: Request) -> JSONResponse:
        async def handle(ctx: _Context) -> Any:
            return await _call(
                ctx.services.knowledge.search_published,
                ctx.actor,
                query=request.query_params.get("q", ""),
                project_id=request.query_params.get("project_id") or None,
                limit=_query_int(request, "limit", 10, 1, 50),
            )

        return await execute(request, handle)

    before = list(app.router.routes)
    app.include_router(router)
    added = list(app.router.routes)[len(before) :]
    if len(added) == 1 and getattr(added[0], "path", None) is None:
        app.router.routes[:] = before + list(router.routes)
