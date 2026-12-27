"""Focused hardening pins for ticket auth, CORS defaults and local binding."""

from __future__ import annotations

import inspect

import httpx
import pytest

from ultimate_agents.dashboard import app as dashboard_app
from ultimate_agents.dashboard.__main__ import _parse_args
from ultimate_agents.dashboard.app import DashboardApp, _StreamTicketStore, _cors_origins_from_env

LOCAL = ("127.0.0.1", 12345)
REMOTE = ("203.0.113.50", 12345)


@pytest.fixture(autouse=True)
def _isolated_env(monkeypatch, tmp_path):
    monkeypatch.setenv("UC_RUNTIME_STATE_DIR", str(tmp_path / "runtime"))
    monkeypatch.setenv("UC_METRICS_DB", str(tmp_path / "metrics.db"))
    for name in (
        "UC_DATABASE_URL",
        "DASHBOARD_PASSWORD",
        "DASHBOARD_USERNAME",
        "UC_DASHBOARD_TOKEN",
        "DASHBOARD_SESSION_SECRET",
        "UC_CORS_ORIGINS",
        "UC_DASHBOARD_TRUST_LOCALHOST",
        "UC_DASHBOARD_ALLOW_OPEN_MUTATIONS",
    ):
        monkeypatch.delenv(name, raising=False)


def _app() -> DashboardApp:
    return DashboardApp(orchestrator=None)


def _client(app: DashboardApp, *, client=REMOTE, headers=None) -> httpx.AsyncClient:
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app._app, client=client),
        base_url="http://dashboard.test",
        headers=headers or {},
    )


def test_stream_tickets_are_single_use_expiring_and_bounded():
    now = [100.0]
    store = _StreamTicketStore(ttl_seconds=30, max_entries=2, clock=lambda: now[0])
    first, expires = store.issue()
    assert expires == 30
    assert store.consume(first) is True
    assert store.consume(first) is False, "a ticket cannot be replayed"

    stale, _ = store.issue()
    now[0] += 31
    assert store.consume(stale) is False

    kept, _ = store.issue()
    extra_a, _ = store.issue()
    extra_b, _ = store.issue()
    assert store.consume(kept) is False, "the oldest ticket is evicted at capacity"
    assert store.consume(extra_a) is True
    assert store.consume(extra_b) is True


@pytest.mark.asyncio
async def test_stream_ticket_issue_is_authenticated_single_use_and_scoped(monkeypatch):
    monkeypatch.setenv("UC_DASHBOARD_TOKEN", "audit-secret")
    import sse_starlette.sse
    from starlette.responses import Response

    # The ticket gate is the subject here; stub the infinite SSE generator so
    # the ASGI test client does not have to cancel a live stream on teardown.
    monkeypatch.setattr(
        sse_starlette.sse,
        "EventSourceResponse",
        lambda _generator: Response(content="ok", media_type="text/plain"),
    )
    app = _app()
    async with _client(app, client=LOCAL) as anonymous:
        assert (await anonymous.post("/dashboard/api/stream/ticket")).status_code == 401

    async with _client(app, headers={"Authorization": "Bearer audit-secret"}) as client:
        issued = await client.post("/dashboard/api/stream/ticket")
        assert issued.status_code == 200
        assert issued.headers["cache-control"] == "no-store"
        ticket = issued.json()["ticket"]
        assert len(ticket) >= 32

    # Tickets are consumed without the long-lived header credential.
    async with _client(app, client=LOCAL) as ticket_client:
        legacy_query = await ticket_client.get("/dashboard/api/stream?token=audit-secret")
        assert legacy_query.status_code == 401, "session/static tokens are never accepted in a URL"
        # A stream ticket cannot be used as general REST authorization.
        assert (
            await ticket_client.get(f"/dashboard/api/experiments?ticket={ticket}")
        ).status_code == 401
        accepted = await ticket_client.get(f"/dashboard/api/stream?ticket={ticket}")
        assert accepted.status_code == 200

        replay = await ticket_client.get(f"/dashboard/api/stream?ticket={ticket}")
        assert replay.status_code == 401
        assert "Invalid or expired stream ticket" in replay.text
    async with _client(
        app, client=LOCAL, headers={"Authorization": "Bearer audit-secret"}
    ) as header_client:
        accepted = await header_client.get("/dashboard/api/stream")
        assert accepted.status_code == 200


def test_cors_is_empty_by_default_and_never_reflects_wildcards(monkeypatch):
    monkeypatch.delenv("UC_CORS_ORIGINS", raising=False)
    assert _cors_origins_from_env() == []
    monkeypatch.setenv("UC_CORS_ORIGINS", "https://ok.example, *, https://second.example")
    assert _cors_origins_from_env() == ["https://ok.example", "https://second.example"]


@pytest.mark.asyncio
async def test_cors_middleware_grants_only_explicit_origins(monkeypatch):
    monkeypatch.delenv("UC_CORS_ORIGINS", raising=False)
    app = _app()
    async with _client(app, client=LOCAL, headers={"Origin": "https://evil.example"}) as client:
        response = await client.get("/dashboard/api/experiments")
        assert response.status_code == 200
        assert "access-control-allow-origin" not in response.headers

    monkeypatch.setenv("UC_CORS_ORIGINS", "https://allowed.example")
    allowed_app = _app()
    async with _client(
        allowed_app, client=LOCAL, headers={"Origin": "https://allowed.example"}
    ) as client:
        allowed = await client.get("/dashboard/api/experiments")
        assert allowed.headers.get("access-control-allow-origin") == "https://allowed.example"
    async with _client(app, client=LOCAL, headers={"Origin": "https://evil.example"}) as client:
        denied = await client.get("/dashboard/api/experiments")
        assert "access-control-allow-origin" not in denied.headers


def test_local_defaults_bind_to_loopback_only():
    assert _parse_args([]).host == "127.0.0.1"
    assert inspect.signature(DashboardApp.start).parameters["host"].default == "127.0.0.1"
    assert dashboard_app.LOGIN_MAX_FAILED_ATTEMPTS == 5
