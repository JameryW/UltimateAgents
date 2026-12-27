"""Shared primitives for the enterprise governance control plane.

The enterprise layer is a thin, durable control plane over the existing
``RuntimeState``.  It does not replace the Rust tool-policy engine or the
evidence-first knowledge gate; it governs who may operate the Dashboard and
how curated knowledge is authored, reviewed, published and retrieved.
"""

from __future__ import annotations

import logging
import time
import uuid
from collections.abc import Mapping
from datetime import datetime, timezone
from typing import Any

logger = logging.getLogger(__name__)

AUDIT_NAMESPACE = "enterprise_audit"
AUDIT_DEFAULT_LIMIT = 50
AUDIT_MAX_LIMIT = 200
AUDIT_SCAN_LIMIT = 5000
AUDIT_BATCH = 250
_AUDIT_INVERSE_BASE = 10**17
_SENSITIVE_KEY_PARTS = ("password", "secret", "token", "hash", "authorization", "cookie")


class EnterpriseError(Exception):
    """A safe, structured error for the enterprise service and HTTP layer."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        status_code: int = 400,
        details: Mapping[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = str(code)
        self.message = str(message)
        self.status_code = int(status_code)
        self.details = dict(details or {})

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"code": self.code, "message": self.message}
        for key, value in self.details.items():
            if key not in ("code", "message"):
                payload[key] = value
        return {"error": payload}


class ValidationError(EnterpriseError):
    def __init__(
        self,
        message: str,
        *,
        code: str = "validation_error",
        details: Mapping[str, Any] | None = None,
    ) -> None:
        super().__init__(code, message, status_code=400, details=details)


class UnauthorizedError(EnterpriseError):
    def __init__(
        self, message: str = "Authentication required", *, code: str = "unauthorized"
    ) -> None:
        super().__init__(code, message, status_code=401)


class ForbiddenError(EnterpriseError):
    def __init__(
        self,
        message: str = "You do not have permission to perform this action",
        *,
        code: str = "forbidden",
        details: Mapping[str, Any] | None = None,
    ) -> None:
        super().__init__(code, message, status_code=403, details=details)


class NotFoundError(EnterpriseError):
    def __init__(self, message: str = "Resource not found", *, code: str = "not_found") -> None:
        super().__init__(code, message, status_code=404)


class ConflictError(EnterpriseError):
    def __init__(
        self, message: str, *, code: str = "conflict", details: Mapping[str, Any] | None = None
    ) -> None:
        super().__init__(code, message, status_code=409, details=details)


def utc_now_iso(timestamp: float | None = None) -> str:
    """Return a UTC ISO-8601 timestamp with milliseconds and a ``Z`` suffix."""

    value = time.time() if timestamp is None else float(timestamp)
    return (
        datetime.fromtimestamp(value, tz=timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def clean_text(
    value: Any,
    *,
    field: str,
    min_len: int = 0,
    max_len: int = 256,
    required: bool = False,
) -> str:
    """Normalize a string field and reject wrong types/oversized input."""

    if value is None:
        if required:
            raise ValidationError(
                f"{field} is required", code="invalid_field", details={"field": field}
            )
        return ""
    if not isinstance(value, str):
        raise ValidationError(
            f"{field} must be a string", code="invalid_field", details={"field": field}
        )
    text = value.strip()
    if required and not text:
        raise ValidationError(
            f"{field} is required", code="invalid_field", details={"field": field}
        )
    if len(text) < min_len:
        raise ValidationError(
            f"{field} must be at least {min_len} characters",
            code="invalid_field",
            details={"field": field},
        )
    if len(text) > max_len:
        raise ValidationError(
            f"{field} must be at most {max_len} characters",
            code="invalid_field",
            details={"field": field},
        )
    return text


def _redact(value: Any, *, depth: int = 0) -> Any:
    """Keep audit details bounded and free of credential-shaped fields."""

    if depth > 4:
        return "[truncated]"
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        return value[:500]
    if isinstance(value, Mapping):
        result: dict[str, Any] = {}
        for index, (key, item) in enumerate(value.items()):
            if index >= 40:
                result["_truncated"] = True
                break
            name = str(key)[:80]
            if any(part in name.lower() for part in _SENSITIVE_KEY_PARTS):
                result[name] = "[redacted]"
            else:
                result[name] = _redact(item, depth=depth + 1)
        return result
    if isinstance(value, (list, tuple)):
        return [_redact(item, depth=depth + 1) for item in value[:40]]
    return str(value)[:200]


class AuditLog:
    """Append-only, newest-first enterprise audit trail on ``RuntimeState``.

    Keys embed an inverted microsecond timestamp so the existing ascending
    keyset query returns the newest events first without a second database or
    an unbounded materialisation.  There is deliberately no update/delete API.
    """

    namespace = AUDIT_NAMESPACE

    def __init__(self, state: Any, *, clock: Any = None) -> None:
        self.state = state
        self._clock = clock or time.time_ns

    def append(
        self,
        *,
        actor: str,
        action: str,
        outcome: str = "success",
        resource_type: str = "",
        resource_id: str = "",
        project_id: str = "",
        details: Mapping[str, Any] | None = None,
        at: str | None = None,
        tx: Any | None = None,
    ) -> dict[str, Any]:
        now_ns = int(self._clock())
        now_sec = now_ns / 1_000_000_000.0
        event_id = "aud_" + uuid.uuid4().hex
        inverse = max(0, _AUDIT_INVERSE_BASE - now_ns // 1000)
        key = f"{inverse:017d}_{event_id}"
        record: dict[str, Any] = {
            "id": event_id,
            "at": at or utc_now_iso(now_sec),
            "actor": str(actor or "anonymous")[:128],
            "action": str(action)[:120],
            "outcome": str(outcome or "success")[:32],
            "resource_type": str(resource_type or "")[:64],
            "resource_id": str(resource_id or "")[:160],
            "project_id": str(project_id or "")[:128],
            "details": _redact(dict(details or {})),
        }

        def put(_current: dict[str, Any]) -> dict[str, Any]:
            return record

        (tx if tx is not None else self.state).mutate(self.namespace, key, put)
        return dict(record)

    def append_in(self, tx: Any, **kwargs: Any) -> dict[str, Any]:
        """Append as part of a caller-owned RuntimeState transaction."""

        return self.append(tx=tx, **kwargs)

    def safe_append(self, **kwargs: Any) -> dict[str, Any] | None:
        """Best-effort audit for request guards that must not fail closed into 500."""

        try:
            return self.append(**kwargs)
        except Exception:  # pragma: no cover - depends on a broken storage backend
            logger.warning("Enterprise audit append failed", exc_info=True)
            return None

    def list(
        self,
        *,
        limit: int = AUDIT_DEFAULT_LIMIT,
        cursor: str = "",
        action: str = "",
        outcome: str = "",
        actor: str = "",
        resource_type: str = "",
        resource_id: str = "",
        project_id: str = "",
    ) -> dict[str, Any]:
        if type(limit) is not int or not 1 <= limit <= AUDIT_MAX_LIMIT:
            raise ValidationError(
                f"limit must be between 1 and {AUDIT_MAX_LIMIT}",
                code="invalid_limit",
                details={"field": "limit"},
            )
        if len(cursor) > 256:
            raise ValidationError(
                "cursor is too long", code="invalid_cursor", details={"field": "cursor"}
            )
        filters = {
            "action": action.strip(),
            "outcome": outcome.strip(),
            "actor": actor.strip(),
            "resource_type": resource_type.strip(),
            "resource_id": resource_id.strip(),
            "project_id": project_id.strip(),
        }
        matches: list[tuple[str, dict[str, Any]]] = []
        after = cursor
        scanned = 0
        more = True
        while more and scanned < AUDIT_SCAN_LIMIT and len(matches) <= limit:
            rows = self.state.query(
                self.namespace,
                after=after,
                limit=min(AUDIT_BATCH, max(1, AUDIT_SCAN_LIMIT - scanned)),
            )
            if not rows:
                more = False
                break
            for row in rows:
                scanned += 1
                key = str(row.get("key", ""))
                record = {k: v for k, v in row.items() if k != "key"}
                if all(
                    not wanted or str(record.get(field, "")) == wanted
                    for field, wanted in filters.items()
                ):
                    matches.append((key, record))
                    if len(matches) > limit:
                        break
            after = str(rows[-1].get("key", after))
            if len(rows) < AUDIT_BATCH:
                more = False
        page = [record for _, record in matches[:limit]]
        next_cursor: str | None = None
        if len(matches) > limit:
            next_cursor = matches[limit - 1][0]
        elif more and after:
            next_cursor = after
        return {
            "items": page,
            "next_cursor": next_cursor,
            "scanned": scanned,
            "truncated_scan": bool(more and scanned >= AUDIT_SCAN_LIMIT),
        }


__all__ = [
    "AUDIT_NAMESPACE",
    "AUDIT_DEFAULT_LIMIT",
    "AUDIT_MAX_LIMIT",
    "AuditLog",
    "ConflictError",
    "EnterpriseError",
    "ForbiddenError",
    "NotFoundError",
    "UnauthorizedError",
    "ValidationError",
    "clean_text",
    "utc_now_iso",
]
