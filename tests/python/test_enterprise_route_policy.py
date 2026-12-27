"""Default-deny route map for managed (directory-user) sessions."""

from __future__ import annotations

from unittest.mock import MagicMock

import pytest
from ultimate_agents.dashboard.app import DashboardApp
from ultimate_agents.enterprise.route_policy import DENIED, resolve_route_policy


@pytest.mark.parametrize(
    ("method", "path", "permissions"),
    [
        ("GET", "/dashboard/api/health", ("dashboard.read",)),
        ("GET", "/dashboard/api/tasks", ("tasks.read",)),
        ("POST", "/dashboard/api/tasks/submit", ("tasks.manage",)),
        ("POST", "/dashboard/api/tasks/abc/pause", ("tasks.manage",)),
        ("POST", "/dashboard/api/tasks/flush-pending", ("tasks.manage",)),
        ("POST", "/dashboard/api/scheduler/jobs/j1/trigger", ("tasks.manage",)),
        ("GET", "/dashboard/api/stream", ("dashboard.read", "tasks.read")),
        ("POST", "/dashboard/api/stream/ticket", ("dashboard.read", "tasks.read")),
        ("GET", "/dashboard/api/repos", ("runtime.read",)),
        ("GET", "/dashboard/api/repos/r1/file", ("runtime.read",)),
        ("GET", "/dashboard/api/experiments", ("runtime.read",)),
        ("GET", "/dashboard/api/inference/operations", ("runtime.read",)),
        (
            "POST",
            "/dashboard/api/inference/operations/op-1/reconcile",
            ("runtime.manage",),
        ),
        ("GET", "/dashboard/api/decisions", ("governance.read",)),
        ("GET", "/dashboard/api/effects", ("governance.read",)),
        ("GET", "/dashboard/api/knowledge", ("knowledge.read",)),
        ("GET", "/dashboard/api/realtime/overview", ("realtime.read",)),
        ("GET", "/dashboard/api/realtime/sessions", ("realtime.read",)),
        ("POST", "/dashboard/api/realtime/decide", ("realtime.use",)),
        ("GET", "/api/approvals", ("governance.read",)),
        ("POST", "/api/approvals", ("governance.manage",)),
        ("POST", "/api/approvals/a1/decide", ("governance.manage",)),
        ("GET", "/api/approvals/export.csv", ("governance.read",)),
        ("GET", "/api/attention", ("governance.read",)),
        ("POST", "/api/attention/a1/resolve", ("governance.manage",)),
        ("GET", "/api/capacity", ("governance.read",)),
        ("GET", "/api/cases/c1", ("governance.read",)),
        ("GET", "/api/proactive/state", ("governance.read",)),
        ("POST", "/api/proactive/mode", ("governance.manage",)),
        ("POST", "/api/watchdog/stall", ("governance.manage",)),
        ("GET", "/api/triggers/subscriptions", ("governance.read",)),
        ("POST", "/api/triggers/ingest", ("governance.manage",)),
        ("GET", "/metrics", ("dashboard.read",)),
    ],
)
def test_known_routes_map_to_exact_permissions(method, path, permissions):
    policy = resolve_route_policy(method, path)
    assert policy.disposition == "allow"
    assert policy.permissions == permissions


def test_auth_and_enterprise_routes_are_explicitly_deferred_or_public():
    for path in (
        "/dashboard/api/auth/login",
        "/dashboard/api/auth/status",
        "/dashboard/api/auth/gateway-token",
        "/dashboard/api/auth/logout",
    ):
        assert resolve_route_policy("POST", path).disposition == "public"
    for path in (
        "/dashboard/api/enterprise/me",
        "/dashboard/api/enterprise/access/users",
        "/dashboard/api/enterprise/knowledge/search",
    ):
        policy = resolve_route_policy("GET", path)
        assert policy.disposition == "deferred"
        assert policy.permissions == ()


def test_unknown_routes_are_default_denied_and_trailing_slashes_normalize():
    for path in (
        "/dashboard/api/not-mapped",
        "/dashboard/api/tasks/abc/unknown",
        "/api/unmapped",
        "/openapi.json",
        "/docs",
        "/",
    ):
        assert resolve_route_policy("GET", path) == DENIED
    policy = resolve_route_policy("GET", "/dashboard/api/tasks/")
    assert policy.disposition == "allow" and policy.permissions == ("tasks.read",)


def test_every_registered_fastapi_route_is_covered_by_the_managed_policy(monkeypatch):
    """A future dashboard route cannot silently bypass the RBAC guard."""

    for name in (
        "DASHBOARD_PASSWORD",
        "DASHBOARD_USERNAME",
        "UC_DASHBOARD_TOKEN",
        "UC_DASHBOARD_TRUST_LOCALHOST",
    ):
        monkeypatch.delenv(name, raising=False)
    app = DashboardApp(orchestrator=MagicMock(), nats_publisher=None)
    seen: set[tuple[str, str]] = set()
    for route in app._app.routes:
        path = getattr(route, "path", None)
        methods = getattr(route, "methods", None)
        if not path or not methods:
            continue
        for method in methods:
            if method in ("HEAD", "OPTIONS"):
                continue
            # FastAPI's automatic docs/OpenAPI endpoints are intentionally not
            # available to managed sessions; assert that they stay denied.
            if path in ("/openapi.json", "/docs", "/docs/oauth2-redirect", "/redoc"):
                assert resolve_route_policy(method, path).disposition == "deny"
                continue
            if path.startswith("/dashboard/api/enterprise"):
                assert resolve_route_policy(method, path).disposition == "deferred"
                continue
            policy = resolve_route_policy(method, path)
            seen.add((method, path))
            assert policy.disposition in ("allow", "public"), (method, path, policy)
    # Verify representative operational routes were actually discovered.
    assert ("GET", "/dashboard/api/tasks") in seen
    assert ("POST", "/dashboard/api/tasks/submit") in seen
    assert ("POST", "/api/approvals/{approval_id}/decide") in seen
    assert ("GET", "/dashboard/api/realtime/overview") in seen
