"""Route-to-permission map for managed enterprise sessions.

Environment-owner/static/service credentials keep their historical access and
are never passed through this map.  A valid directory-user session is
default-deny: every Dashboard REST or governance API route must be listed here
or it is refused with ``403 forbidden``.  The new enterprise management routes
are deferred to their handlers because those handlers enforce finer-grained,
project-scoped permissions and object-level checks.
"""

from __future__ import annotations

from dataclasses import dataclass

ENTERPRISE_PREFIX = "/dashboard/api/enterprise"


@dataclass(frozen=True)
class RoutePolicy:
    disposition: str  # "public" | "deferred" | "allow" | "deny"
    permissions: tuple[str, ...] = ()
    description: str = ""


def _allow(*permissions: str, description: str = "") -> RoutePolicy:
    return RoutePolicy("allow", tuple(permissions), description)


PUBLIC = RoutePolicy(
    "public", description="Authentication endpoints establish or inspect the session itself"
)
DEFERRED = RoutePolicy(
    "deferred", description="Enterprise handler enforces scoped and object-level permissions"
)
DENIED = RoutePolicy("deny", description="Unmapped route for a directory-user session")


def _normalize_path(path: str) -> str:
    if not isinstance(path, str) or not path:
        return "/"
    if len(path) > 1 and path.endswith("/"):
        return path.rstrip("/") or "/"
    return path


def resolve_route_policy(method: str, path: str) -> RoutePolicy:
    """Return the required permission set for ``method path``.

    Ordering distinguishes read from write on the same prefix.  System-level
    permissions passed here are checked against a global grant; knowledge
    scoping is handled inside the enterprise knowledge handlers.
    """

    verb = str(method or "").upper()
    route = _normalize_path(path)

    if route in (
        "/dashboard/api/auth/login",
        "/dashboard/api/auth/status",
        "/dashboard/api/auth/gateway-token",
        "/dashboard/api/auth/logout",
    ):
        return PUBLIC
    if route == ENTERPRISE_PREFIX or route.startswith(ENTERPRISE_PREFIX + "/"):
        return DEFERRED

    # ── Dashboard operational API ─────────────────────────────────────
    if route in (
        "/dashboard/api/health",
        "/dashboard/api/workers",
        "/dashboard/api/scheduler",
        "/dashboard/api/agent-kinds",
        "/dashboard/api/alerts",
        "/dashboard/api/trend",
        "/metrics",
    ):
        return _allow("dashboard.read", description="Runtime health and inventory read")
    if route == "/dashboard/api/repos" or route.startswith("/dashboard/api/repos/"):
        return _allow("runtime.read", description="Repository and file inspection")
    if route in (
        "/dashboard/api/tasks",
        "/dashboard/api/events",
        "/dashboard/api/workflows/replays",
    ):
        return _allow("tasks.read", description="Tasks, events and workflow replay read")
    if route == "/dashboard/api/stream":
        return _allow("dashboard.read", "tasks.read", description="SSE task/health snapshot stream")
    if route == "/dashboard/api/stream/ticket":
        return _allow("dashboard.read", "tasks.read", description="Mint one-time SSE stream ticket")
    if route == "/dashboard/api/experiments" or route.startswith("/dashboard/api/experiments/"):
        return _allow("runtime.read", description="Experiment history and artifacts read")
    if route == "/dashboard/api/inference/operations":
        return _allow("runtime.read", description="Inference operations read")
    if route == "/dashboard/api/inference/operations/reconcile" or route.startswith(
        "/dashboard/api/inference/operations/"
    ):
        return _allow("runtime.manage", description="Inference operation reconciliation")
    if route in (
        "/dashboard/api/context/manifests",
        "/dashboard/api/decisions",
        "/dashboard/api/effects",
        "/dashboard/api/wiring",
    ):
        return _allow("governance.read", description="Governance/explainability read projection")
    if route == "/dashboard/api/knowledge":
        return _allow("knowledge.read", description="Legacy knowledge overview read")

    if verb == "POST":
        if (
            route == "/dashboard/api/tasks/submit"
            or route.startswith("/dashboard/api/tasks/")
            or route.startswith("/dashboard/api/scheduler/jobs/")
        ):
            return _allow("tasks.manage", description="Task and scheduler mutation")

    # ── Governance plane routers ──────────────────────────────────────
    if (
        route.startswith("/api/approvals")
        or route.startswith("/api/attention")
        or route.startswith("/api/capacity")
        or route.startswith("/api/cases")
        or route.startswith("/api/proactive")
        or route.startswith("/api/watchdog")
        or route.startswith("/api/triggers")
    ):
        if verb in ("GET", "HEAD"):
            return _allow("governance.read", description="Governance projection read")
        return _allow("governance.manage", description="Governance mutation")

    # ── Realtime decision studio ─────────────────────────────────────
    if route in ("/dashboard/api/realtime/overview", "/dashboard/api/realtime/sessions"):
        return _allow("realtime.read", description="Realtime service telemetry")
    if route == "/dashboard/api/realtime/decide":
        return _allow("realtime.use", description="Realtime screenshot decision submission")

    return DENIED


__all__ = [
    "DEFERRED",
    "DENIED",
    "ENTERPRISE_PREFIX",
    "PUBLIC",
    "RoutePolicy",
    "resolve_route_policy",
]
