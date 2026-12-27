"""Logout revocation for signed Dashboard sessions and Gateway capabilities."""

from __future__ import annotations

import json
from unittest.mock import MagicMock

import httpx
import pytest
from ultimate_agents.dashboard.app import DashboardApp
from ultimate_agents.dashboard.auth_revocation import (
    REVOCATION_FILE_NAME,
    AuthRevocationStore,
    valid_token_id,
)

REMOTE = ("203.0.113.1", 12345)
PASSWORD = "s3cret-login"
GATEWAY_STATIC = "gateway-bearer"


def _client(app: DashboardApp, headers: dict[str, str] | None = None) -> httpx.AsyncClient:
    transport = httpx.ASGITransport(app=app._app, client=REMOTE)
    return httpx.AsyncClient(
        transport=transport,
        base_url="http://dashboard.test",
        headers=headers or {},
    )


def test_revocation_store_round_trip_external_update_expiry_and_sanitizing(tmp_path):
    store = AuthRevocationStore(tmp_path / "auth-revocations")
    first = "a" * 32
    second = "b" * 32
    assert store.revoke(first, 1_200, now=1_000)
    assert store.revoke("invalid id", 1_200, now=1_000) is False
    assert store.revoke(second, 999, now=1_000) is False
    assert store.is_revoked(first, now=1_001)
    assert store.is_revoked(first, now=1_200) is False
    raw = (store.directory / REVOCATION_FILE_NAME).read_text(encoding="utf-8")
    assert raw == f"{first} 1200\n"
    assert "secret" not in raw and "token" not in raw

    # A separate writer appends an entry; size/mtime change invalidates the
    # reader cache, mirroring the Gateway observing API logout records.
    with (store.directory / REVOCATION_FILE_NAME).open("a", encoding="utf-8") as stream:
        stream.write(f"malformed\n{second} 1300\n")
    assert store.is_revoked(second, now=1_001)
    assert store.is_revoked(first, now=1_001)

    # The next logout rewrites the log atomically: expired and malformed lines
    # are pruned, while live entries from other writers survive.
    third = "c" * 32
    assert store.revoke(third, 1_400, now=1_250)
    compacted = (store.directory / REVOCATION_FILE_NAME).read_text(encoding="utf-8")
    assert compacted.splitlines() == [f"{second} 1300", f"{third} 1400"]
    assert not store.is_revoked(first, now=1_251)
    assert store.is_revoked(second, now=1_251)
    assert store.is_revoked(third, now=1_251)
    assert store.lock_path.exists()


def test_revocation_store_disabled_without_env_or_blank_dir(monkeypatch):
    monkeypatch.delenv("UC_AUTH_REVOCATION_DIR", raising=False)
    assert AuthRevocationStore.from_env() is None
    assert AuthRevocationStore.from_env({"UC_AUTH_REVOCATION_DIR": "  "}) is None
    assert valid_token_id("a" * 32) and not valid_token_id("short")


@pytest.mark.asyncio
async def test_logout_revokes_session_and_gateway_capability_without_touching_static_access(
    monkeypatch, tmp_path
):
    revocations = tmp_path / "revocations"
    monkeypatch.setenv("UC_DASHBOARD_USERNAME", "operator")
    monkeypatch.setenv("DASHBOARD_USERNAME", "operator")
    monkeypatch.setenv("DASHBOARD_PASSWORD", PASSWORD)
    monkeypatch.setenv("UC_DASHBOARD_TOKEN", GATEWAY_STATIC)
    monkeypatch.setenv("UC_AUTH_REVOCATION_DIR", str(revocations))
    app = DashboardApp(orchestrator=MagicMock(), nats_publisher=None)

    async with _client(app) as client:
        login = await client.post(
            "/dashboard/api/auth/login",
            json={"username": "operator", "password": PASSWORD},
        )
        assert login.status_code == 200
        payload = login.json()
        session = payload["access_token"]
        gateway_capability = payload["gateway_access_token"]
        assert gateway_capability.startswith("ugw1.")
        assert app._login is not None

        session_claims = app._login.verify_session_claims(session)
        gateway_claims = app._login.verify_gateway_capability(gateway_capability)
        assert session_claims is not None and gateway_claims is not None
        session_jti = str(session_claims["jti"])
        gateway_jti = str(gateway_claims["jti"])
        assert gateway_claims["sid"] == session_jti
        assert gateway_jti != session_jti
        auth = {"Authorization": f"Bearer {session}"}
        assert (await client.get("/dashboard/api/auth/status", headers=auth)).json() == {
            "auth_required": True,
            "authenticated": True,
        }

        # Unauthenticated or malformed logout cannot write revocations.
        assert (await client.post("/dashboard/api/auth/logout")).status_code == 401
        assert (
            await client.post(
                "/dashboard/api/auth/logout", headers={"Authorization": "Bearer wrong"}
            )
        ).status_code == 401

        revoked = await client.post(
            "/dashboard/api/auth/logout",
            headers=auth,
            json={"gateway_access_token": gateway_capability},
        )
        assert revoked.status_code == 200
        assert revoked.headers["cache-control"] == "no-store"
        assert revoked.json() == {"revoked": 2}

        # Both signed credentials are rejected immediately; nothing waits for TTL.
        assert (await client.get("/dashboard/api/auth/status", headers=auth)).json() == {
            "auth_required": True,
            "authenticated": False,
        }
        refresh = await client.post("/dashboard/api/auth/gateway-token", headers=auth)
        assert refresh.status_code == 401
        ticket = await client.post("/dashboard/api/stream/ticket", headers=auth)
        assert ticket.status_code == 401
        second_logout = await client.post("/dashboard/api/auth/logout", headers=auth)
        assert second_logout.status_code == 401

        # Static automation credentials remain valid and never enter the jti log.
        static_auth = {"Authorization": f"Bearer {PASSWORD}"}
        assert (await client.get("/dashboard/api/auth/status", headers=static_auth)).json() == {
            "auth_required": True,
            "authenticated": True,
        }
        static_logout = await client.post("/dashboard/api/auth/logout", headers=static_auth)
        assert static_logout.status_code == 200 and static_logout.json() == {"revoked": 0}

        # A fresh login gets distinct ids and remains usable after the old logout.
        second = await client.post(
            "/dashboard/api/auth/login",
            json={"username": "operator", "password": PASSWORD},
        )
        second_payload = second.json()
        second_auth = {"Authorization": f"Bearer {second_payload['access_token']}"}
        assert (await client.get("/dashboard/api/auth/status", headers=second_auth)).json() == {
            "auth_required": True,
            "authenticated": True,
        }

    lines = (revocations / REVOCATION_FILE_NAME).read_text(encoding="utf-8").splitlines()
    assert len(lines) == 2
    assert {line.split()[0] for line in lines} == {session_jti, gateway_jti}
    raw = "\n".join(lines)
    assert session not in raw and gateway_capability not in raw
    assert PASSWORD not in raw and GATEWAY_STATIC not in raw


@pytest.mark.asyncio
async def test_logout_without_shared_store_clears_client_but_does_not_claim_revocation(
    monkeypatch,
):
    monkeypatch.delenv("UC_AUTH_REVOCATION_DIR", raising=False)
    monkeypatch.setenv("DASHBOARD_USERNAME", "operator")
    monkeypatch.setenv("DASHBOARD_PASSWORD", PASSWORD)
    monkeypatch.delenv("UC_DASHBOARD_TOKEN", raising=False)
    app = DashboardApp(orchestrator=MagicMock(), nats_publisher=None)
    async with _client(app) as client:
        login = (
            await client.post(
                "/dashboard/api/auth/login",
                json={"username": "operator", "password": PASSWORD},
            )
        ).json()
        auth = {"Authorization": f"Bearer {login['access_token']}"}
        response = await client.post("/dashboard/api/auth/logout", headers=auth)
        assert response.status_code == 200
        payload = response.json()
        assert payload == {"revoked": 0}
        # Without a shared store the endpoint reports zero, not a false success.
        status = await client.get("/dashboard/api/auth/status", headers=auth)
        assert status.json()["authenticated"]
        # JSON is never returned with raw token material.
        assert json.loads(response.text) == {"revoked": 0}
