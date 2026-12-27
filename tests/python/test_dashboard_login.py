"""Tests for dashboard username/password login and signed browser sessions."""

from __future__ import annotations

import base64
import json
from unittest.mock import MagicMock

import httpx
import pytest
from ultimate_agents.dashboard import app as dashboard_app
from ultimate_agents.dashboard.app import DashboardApp
from ultimate_agents.dashboard.login_auth import (
    DEFAULT_GATEWAY_CAPABILITY_TTL_SECONDS,
    DEFAULT_SESSION_TTL_SECONDS,
    DEFAULT_USERNAME,
    MAX_SESSION_TTL_SECONDS,
    MAX_USERNAME_LENGTH,
    MIN_SESSION_TTL_SECONDS,
    DashboardLogin,
)

REMOTE = ("203.0.113.1", 12345)
LOCAL = ("127.0.0.1", 12345)


@pytest.fixture(autouse=True)
def _clean_login_env(monkeypatch, tmp_path):
    monkeypatch.setenv("UC_RUNTIME_STATE_DIR", str(tmp_path / "runtime"))
    for name in (
        "DASHBOARD_USERNAME",
        "DASHBOARD_PASSWORD",
        "DASHBOARD_SESSION_TTL_SECONDS",
        "DASHBOARD_SESSION_SECRET",
        "DASHBOARD_GATEWAY_TOKEN_TTL_SECONDS",
        "UC_AUTH_REVOCATION_DIR",
        "UC_DASHBOARD_USERNAME",
        "UC_DASHBOARD_TOKEN",
        "UC_DASHBOARD_TRUST_LOCALHOST",
        "UC_DASHBOARD_ALLOW_OPEN_MUTATIONS",
    ):
        monkeypatch.delenv(name, raising=False)


def _app(publisher=None) -> DashboardApp:
    return DashboardApp(orchestrator=MagicMock(), nats_publisher=publisher)


def _client(
    app: DashboardApp, *, headers: dict[str, str] | None = None, client=REMOTE
) -> httpx.AsyncClient:
    transport = httpx.ASGITransport(app=app._app, client=client)
    return httpx.AsyncClient(
        transport=transport,
        base_url="http://dashboard.test",
        headers=headers or {},
    )


def _configure_login(
    monkeypatch, *, username="operator", password="s3cret-login", gateway="gateway-bearer"
):
    monkeypatch.setenv("DASHBOARD_USERNAME", username)
    monkeypatch.setenv("DASHBOARD_PASSWORD", password)
    if gateway is None:
        monkeypatch.delenv("UC_DASHBOARD_TOKEN", raising=False)
    else:
        monkeypatch.setenv("UC_DASHBOARD_TOKEN", gateway)


def test_login_config_defaults_and_env_precedence():
    assert DashboardLogin.from_env({}) is None
    assert DashboardLogin.from_env({"DASHBOARD_PASSWORD": "   "}) is None

    token_only = DashboardLogin.from_env({"UC_DASHBOARD_TOKEN": "shared-token"})
    assert token_only is not None
    assert token_only.username == DEFAULT_USERNAME == "admin"
    assert token_only.gateway_token == "shared-token"
    assert token_only.session_ttl_seconds == DEFAULT_SESSION_TTL_SECONDS
    assert token_only.verify_credentials("admin", "shared-token") is True
    assert token_only.verify_credentials("admin", "wrong") is False

    explicit = DashboardLogin.from_env(
        {
            "DASHBOARD_USERNAME": "  alice  ",
            "DASHBOARD_PASSWORD": "pw",
            "UC_DASHBOARD_USERNAME": "ignored",
            "UC_DASHBOARD_TOKEN": "gateway",
            "DASHBOARD_SESSION_TTL_SECONDS": "900",
        }
    )
    assert explicit is not None
    assert explicit.username == "alice"
    assert explicit.gateway_token == "gateway"
    assert explicit.session_ttl_seconds == 900
    assert explicit.verify_credentials(" alice ", "pw") is True
    assert explicit.verify_credentials("alice", "gateway") is False
    assert explicit.verify_credentials("admin", "pw") is False

    fallback_username = DashboardLogin.from_env(
        {"UC_DASHBOARD_USERNAME": "uc-user", "UC_DASHBOARD_TOKEN": "t"}
    )
    assert fallback_username is not None and fallback_username.username == "uc-user"
    whitespace_username = DashboardLogin.from_env(
        {"DASHBOARD_USERNAME": "  ", "UC_DASHBOARD_TOKEN": "t"}
    )
    assert whitespace_username is not None and whitespace_username.username == "admin"

    for raw, expected in (
        ("1", MIN_SESSION_TTL_SECONDS),
        ("not-a-number", DEFAULT_SESSION_TTL_SECONDS),
        ("999999999", MAX_SESSION_TTL_SECONDS),
        ("", DEFAULT_SESSION_TTL_SECONDS),
    ):
        parsed = DashboardLogin.from_env(
            {"DASHBOARD_PASSWORD": "pw", "DASHBOARD_SESSION_TTL_SECONDS": raw}
        )
        assert parsed is not None and parsed.session_ttl_seconds == expected

    no_gateway = DashboardLogin.from_env({"DASHBOARD_USERNAME": "root", "DASHBOARD_PASSWORD": "pw"})
    assert no_gateway is not None and no_gateway.gateway_token is None


def test_session_tokens_are_signed_expiring_and_bound_to_credentials():
    login = DashboardLogin(
        username="alice", password="pw", gateway_token="gateway", session_ttl_seconds=600
    )
    token, expires_at = login.issue_session(now=10_000)
    assert expires_at == 10_600
    assert token.startswith("ucs1.") and token.count(".") == 2
    assert "pw" not in token and "alice" not in token
    assert "gateway" not in token
    assert login.verify_session(token, now=10_000) == "alice"
    assert login.verify_session(token, now=10_599) == "alice"
    assert login.verify_session(token, now=10_600) is None
    assert login.verify_session(token, now=9_000) is None

    payload_b64 = token.split(".")[1]
    padded = payload_b64 + "=" * (-len(payload_b64) % 4)
    payload = json.loads(base64.urlsafe_b64decode(padded))
    assert len(payload.pop("jti")) == 32
    assert payload == {"v": 1, "sub": "alice", "iat": 10_000, "exp": 10_600}

    prefix, body, signature = token.split(".")
    tampered_body = (
        base64.urlsafe_b64encode(
            json.dumps({"v": 1, "sub": "root", "iat": 10_000, "exp": 10_600}).encode()
        )
        .rstrip(b"=")
        .decode()
    )
    assert login.verify_session(f"{prefix}.{tampered_body}.{signature}", now=10_000) is None
    flipped = ("A" if signature[0] != "A" else "B") + signature[1:]
    assert login.verify_session(f"{prefix}.{body}.{flipped}", now=10_000) is None
    for malformed in (
        None,
        123,
        "",
        "ucs1",
        "ucs1.a",
        "ucs1.a.b.c",
        "ucs2." + body + "." + signature,
        token + ".x",
    ):
        assert login.verify_session(malformed, now=10_000) is None

    rotated = DashboardLogin(
        username="alice", password="new-pw", gateway_token="gateway", session_ttl_seconds=600
    )
    assert rotated.verify_session(token, now=10_000) is None
    renamed = DashboardLogin(
        username="bob", password="pw", gateway_token="gateway", session_ttl_seconds=600
    )
    assert renamed.verify_session(token, now=10_000) is None
    shorter = DashboardLogin(
        username="alice", password="pw", gateway_token="gateway", session_ttl_seconds=300
    )
    assert shorter.verify_session(token, now=10_000) is None


def test_password_rotation_invalidates_sessions_with_fixed_signing_secret():
    old = DashboardLogin.from_env(
        {
            "DASHBOARD_USERNAME": "operator",
            "DASHBOARD_PASSWORD": "first-pw",
            "DASHBOARD_SESSION_SECRET": "separate-signing-secret",
        }
    )
    rotated = DashboardLogin.from_env(
        {
            "DASHBOARD_USERNAME": "operator",
            "DASHBOARD_PASSWORD": "second-pw",
            "DASHBOARD_SESSION_SECRET": "separate-signing-secret",
        }
    )
    assert old is not None and rotated is not None
    token, _ = old.issue_session(now=10_000)
    assert old.verify_session(token, now=10_001) == "operator"
    # The signing secret deliberately stayed the same; the password change
    # alone must revoke every previously issued browser session.
    assert rotated.verify_session(token, now=10_001) is None
    assert rotated.verify_credentials("operator", "second-pw") is True


def test_credential_verification_rejects_non_strings_and_both_factors_must_match():
    login = DashboardLogin(username="alice", password="pw", gateway_token=None)
    assert login.verify_credentials("alice", "pw") is True
    assert login.verify_credentials("alice", "") is False
    assert login.verify_credentials("", "pw") is False
    assert login.verify_credentials("alice", "PW") is False
    assert login.verify_credentials(" ALICE ", "pw") is False
    assert login.verify_credentials(None, "pw") is False
    assert login.verify_credentials("alice", None) is False
    assert login.verify_credentials(["alice"], "pw") is False
    assert login.login("alice", "wrong") is None


@pytest.mark.asyncio
async def test_login_returns_signed_session_and_gateway_capability(monkeypatch):
    _configure_login(monkeypatch)
    app = _app()
    async with _client(app) as client:
        response = await client.post(
            "/dashboard/api/auth/login",
            json={"username": "operator", "password": "s3cret-login"},
        )
        assert response.status_code == 200, response.text
        assert response.headers["cache-control"] == "no-store"
        payload = response.json()
        assert payload["authenticated"] is True
        assert payload["username"] == "operator"
        assert payload["token_type"] == "bearer"
        assert payload["expires_in"] == DEFAULT_SESSION_TTL_SECONDS
        assert isinstance(payload["expires_at"], int)
        assert payload["gateway_access_token"].startswith("ugw1.")
        assert payload["gateway_access_token"] != "gateway-bearer"
        assert payload["gateway_token_type"] == "bearer"
        assert payload["gateway_expires_in"] == DEFAULT_GATEWAY_CAPABILITY_TTL_SECONDS
        assert isinstance(payload["gateway_expires_at"], int)
        access_token = payload["access_token"]
        assert access_token.startswith("ucs1.")
        assert access_token not in ("s3cret-login", "gateway-bearer")
        assert "s3cret-login" not in response.text
        assert app._login is not None
        assert app._login.verify_session(access_token) == "operator"
        session_claims = app._login.verify_session_claims(access_token)
        gateway_claims = app._login.verify_gateway_capability(payload["gateway_access_token"])
        assert session_claims is not None and gateway_claims is not None
        assert gateway_claims["sid"] == session_claims["jti"]

        status = await client.get("/dashboard/api/auth/status")
        assert status.status_code == 200
        assert status.json() == {"auth_required": True, "authenticated": False}

        status = await client.get(
            "/dashboard/api/auth/status", headers={"Authorization": f"Bearer {access_token}"}
        )
        assert status.json() == {"auth_required": True, "authenticated": True}

        # Query-string sessions are restricted to the SSE stream.
        status = await client.get("/dashboard/api/auth/status", params={"token": access_token})
        assert status.json() == {"auth_required": True, "authenticated": False}

        # Legacy automation bearer still authenticates the REST API.
        status = await client.get(
            "/dashboard/api/auth/status", headers={"Authorization": "Bearer s3cret-login"}
        )
        assert status.json() == {"auth_required": True, "authenticated": True}

        # The gateway bearer alone is not a Dashboard session when a distinct
        # DASHBOARD_PASSWORD is configured (legacy precedence is preserved).
        status = await client.get(
            "/dashboard/api/auth/status", headers={"Authorization": "Bearer gateway-bearer"}
        )
        assert status.json() == {"auth_required": True, "authenticated": False}

        forged = access_token[:-1] + ("A" if access_token[-1] != "A" else "B")
        status = await client.get(
            "/dashboard/api/auth/status", headers={"Authorization": f"Bearer {forged}"}
        )
        assert status.json() == {"auth_required": True, "authenticated": False}


def test_gateway_capability_is_scoped_short_lived_and_password_bound():
    old = DashboardLogin(
        username="alice",
        password="first-pw",
        gateway_token="static-service-token",
        signing_secret="fixed-signing-secret",
        gateway_capability_ttl_seconds=120,
    )
    rotated = DashboardLogin(
        username="alice",
        password="second-pw",
        gateway_token="static-service-token",
        signing_secret="fixed-signing-secret",
        gateway_capability_ttl_seconds=120,
    )
    assert old.gateway_capability_ttl_seconds == 120
    capability, expires_at = old.issue_gateway_capability(now=10_000)
    assert capability.startswith("ugw1.")
    assert expires_at == 10_120
    assert capability != "static-service-token"
    parts = capability.split(".")
    assert len(parts) == 3
    raw = parts[1] + "=" * (-len(parts[1]) % 4)
    payload = json.loads(base64.urlsafe_b64decode(raw))
    assert len(payload.pop("jti")) == 32
    assert payload == {"v": 1, "aud": "gateway", "sub": "alice", "iat": 10_000, "exp": 10_120}
    # Domain separation: a Gateway capability is not a Dashboard REST session.
    assert old.verify_session(capability, now=10_001) is None
    reissued, reissued_expires = old.issue_gateway_capability(now=10_000)
    assert reissued_expires == expires_at and reissued != capability
    assert old.verify_gateway_capability(capability, now=10_001)["exp"] == 10_120
    assert rotated.issue_gateway_capability(now=10_000)[0] != capability


@pytest.mark.asyncio
async def test_gateway_capability_refresh_requires_auth_and_never_returns_the_static_token(
    monkeypatch,
):
    _configure_login(monkeypatch)
    app = _app()
    async with _client(app) as anonymous:
        assert (await anonymous.post("/dashboard/api/auth/gateway-token")).status_code == 401
    async with _client(app) as client:
        login = await client.post(
            "/dashboard/api/auth/login",
            json={"username": "operator", "password": "s3cret-login"},
        )
        session = login.json()["access_token"]
        refreshed = await client.post(
            "/dashboard/api/auth/gateway-token",
            headers={"Authorization": f"Bearer {session}"},
        )
    assert refreshed.status_code == 200
    assert refreshed.headers["cache-control"] == "no-store"
    payload = refreshed.json()
    assert payload["gateway_access_token"].startswith("ugw1.")
    assert payload["gateway_access_token"] != "gateway-bearer"
    assert payload["gateway_token_type"] == "bearer"
    assert payload["expires_in"] == DEFAULT_GATEWAY_CAPABILITY_TTL_SECONDS
    assert isinstance(payload["expires_at"], int)
    assert app._login is not None
    session_claims = app._login.verify_session_claims(session)
    refreshed_claims = app._login.verify_gateway_capability(payload["gateway_access_token"])
    assert session_claims is not None and refreshed_claims is not None
    assert refreshed_claims["sid"] == session_claims["jti"]


@pytest.mark.asyncio
async def test_signed_session_opens_protected_routes_but_is_not_a_legacy_password(monkeypatch):
    _configure_login(monkeypatch)
    app = _app()
    async with _client(app) as client:
        login = await client.post(
            "/dashboard/api/auth/login",
            json={"username": "operator", "password": "s3cret-login"},
        )
        session = login.json()["access_token"]

        unauthenticated = await client.post("/dashboard/api/tasks/submit", json={"description": ""})
        assert unauthenticated.status_code == 401

        via_header = await client.post(
            "/dashboard/api/tasks/submit",
            json={"description": ""},
            headers={"Authorization": f"Bearer {session}"},
        )
        assert via_header.status_code == 400
        assert via_header.json()["error"] == "description is required"

        via_query = await client.post(
            "/dashboard/api/tasks/submit",
            params={"token": session},
            json={"description": ""},
        )
        assert via_query.status_code == 401

        legacy = await client.post(
            "/dashboard/api/tasks/submit",
            json={"description": ""},
            headers={"Authorization": "Bearer s3cret-login"},
        )
        assert legacy.status_code == 400


@pytest.mark.asyncio
async def test_wrong_username_and_wrong_password_get_the_same_generic_rejection(monkeypatch):
    _configure_login(monkeypatch)
    app = _app()
    async with _client(app) as client:
        responses = []
        for username, password in (
            ("operator", "wrong-password"),
            ("wrong-user", "s3cret-login"),
            ("", "s3cret-login"),
            ("operator", ""),
            ("admin", "gateway-bearer"),
        ):
            response = await client.post(
                "/dashboard/api/auth/login", json={"username": username, "password": password}
            )
            assert response.status_code == 401
            assert response.headers["cache-control"] == "no-store"
            payload = response.json()
            assert payload == {
                "error": {"code": "invalid_credentials", "message": "Invalid username or password"}
            }
            assert "s3cret-login" not in response.text
            responses.append(response.text)
        assert len(set(responses)) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("body", "expected_content_type"),
    [
        ("not-json", None),
        ("[]", None),
    ],
)
async def test_login_rejects_malformed_bodies(monkeypatch, body, expected_content_type):
    _configure_login(monkeypatch)
    app = _app()
    async with _client(app) as client:
        response = await client.post(
            "/dashboard/api/auth/login",
            content=body,
            headers={"Content-Type": expected_content_type or "application/json"},
        )
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "invalid_request"


@pytest.mark.asyncio
async def test_login_validates_field_types_and_lengths(monkeypatch):
    _configure_login(monkeypatch)
    app = _app()
    async with _client(app) as client:
        for payload in (
            {},
            {"username": "operator"},
            {"password": "s3cret-login"},
            {"username": 5, "password": "s3cret-login"},
            {"username": "operator", "password": None},
            {"username": "x" * (MAX_USERNAME_LENGTH + 1), "password": "pw"},
            {"username": "operator", "password": "x" * 5000},
        ):
            response = await client.post("/dashboard/api/auth/login", json=payload)
            assert response.status_code == 400, payload
            assert response.json()["error"]["code"] == "invalid_request"
            assert response.headers["cache-control"] == "no-store"


@pytest.mark.asyncio
async def test_token_only_deployment_gets_username_admin_and_shared_password(monkeypatch):
    monkeypatch.setenv("UC_DASHBOARD_TOKEN", "legacy-shared-token")
    app = _app()
    async with _client(app) as client:
        rejected = await client.post(
            "/dashboard/api/auth/login", json={"username": "admin", "password": "wrong"}
        )
        assert rejected.status_code == 401
        accepted = await client.post(
            "/dashboard/api/auth/login",
            json={"username": "admin", "password": "legacy-shared-token"},
        )
        assert accepted.status_code == 200
        payload = accepted.json()
        assert payload["username"] == "admin"
        assert payload["gateway_access_token"].startswith("ugw1.")
        assert payload["gateway_access_token"] != "legacy-shared-token"
        assert app._login.gateway_token == "legacy-shared-token"
        assert payload["access_token"] != "legacy-shared-token"
        assert app._login is not None
        assert app._login.verify_session(payload["access_token"]) == "admin"


@pytest.mark.asyncio
async def test_dashboard_only_password_issues_signed_gateway_capability(monkeypatch):
    monkeypatch.setenv("DASHBOARD_USERNAME", "local-operator")
    monkeypatch.setenv("DASHBOARD_PASSWORD", "local-password")
    app = _app()
    async with _client(app) as client:
        response = await client.post(
            "/dashboard/api/auth/login",
            json={"username": "local-operator", "password": "local-password"},
        )
    assert response.status_code == 200
    payload = response.json()
    assert payload["gateway_access_token"].startswith("ugw1.")
    assert payload["gateway_expires_in"] == DEFAULT_GATEWAY_CAPABILITY_TTL_SECONDS


@pytest.mark.asyncio
async def test_open_dashboard_reports_no_login_required_and_refuses_exchange(monkeypatch):
    app = _app()
    async with _client(app) as client:
        status = await client.get("/dashboard/api/auth/status")
        assert status.status_code == 200
        assert status.json() == {"auth_required": False, "authenticated": True}
        login = await client.post(
            "/dashboard/api/auth/login", json={"username": "admin", "password": "anything"}
        )
        assert login.status_code == 503
        assert login.json()["error"]["code"] == "auth_not_configured"
        assert login.headers["cache-control"] == "no-store"


@pytest.mark.asyncio
async def test_rotating_credentials_invalidates_existing_sessions(monkeypatch):
    _configure_login(monkeypatch, username="operator", password="first-pw", gateway="gateway")
    first_app = _app()
    async with _client(first_app) as client:
        login = await client.post(
            "/dashboard/api/auth/login", json={"username": "operator", "password": "first-pw"}
        )
        session = login.json()["access_token"]
        assert (
            await client.get(
                "/dashboard/api/auth/status", headers={"Authorization": f"Bearer {session}"}
            )
        ).json()["authenticated"] is True

    monkeypatch.setenv("DASHBOARD_PASSWORD", "second-pw")
    second_app = _app()
    async with _client(second_app) as client:
        status = await client.get(
            "/dashboard/api/auth/status", headers={"Authorization": f"Bearer {session}"}
        )
        assert status.json() == {"auth_required": True, "authenticated": False}
        assert (
            await client.get(
                "/dashboard/api/experiments", headers={"Authorization": f"Bearer {session}"}
            )
        ).status_code == 401
        login = await client.post(
            "/dashboard/api/auth/login", json={"username": "operator", "password": "second-pw"}
        )
        assert login.status_code == 200


@pytest.mark.asyncio
async def test_trusted_localhost_bypass_is_reflected_in_auth_status(monkeypatch):
    _configure_login(monkeypatch)
    monkeypatch.setenv("UC_DASHBOARD_TRUST_LOCALHOST", "1")
    app = _app()
    async with _client(app, client=LOCAL) as client:
        status = await client.get("/dashboard/api/auth/status")
        assert status.json() == {"auth_required": True, "authenticated": True}
    async with _client(app, client=LOCAL, headers={"X-Forwarded-For": "203.0.113.9"}) as client:
        status = await client.get("/dashboard/api/auth/status")
        assert status.json() == {"auth_required": True, "authenticated": False}
    async with _client(app, client=REMOTE) as client:
        status = await client.get("/dashboard/api/auth/status")
        assert status.json() == {"auth_required": True, "authenticated": False}


@pytest.mark.asyncio
async def test_isolated_login_accepts_custom_ttl_and_signing_secret(monkeypatch):
    monkeypatch.setenv("DASHBOARD_USERNAME", "duty")
    monkeypatch.setenv("DASHBOARD_PASSWORD", "pw-one")
    monkeypatch.setenv("UC_DASHBOARD_TOKEN", "gateway")
    monkeypatch.setenv("DASHBOARD_SESSION_TTL_SECONDS", "300")
    monkeypatch.setenv("DASHBOARD_SESSION_SECRET", "separate-signing-secret")
    app = _app()
    async with _client(app) as client:
        response = await client.post(
            "/dashboard/api/auth/login", json={"username": "duty", "password": "pw-one"}
        )
    assert response.status_code == 200
    assert response.json()["expires_in"] == 300
    assert app._login is not None
    token = response.json()["access_token"]
    assert app._login.verify_session(token) == "duty"
    # A different login app with the same password but no separate signing
    # secret must not accept the token.
    monkeypatch.delenv("DASHBOARD_SESSION_SECRET")
    other = _app()
    assert other._login is not None
    assert other._login.verify_session(token) is None


@pytest.mark.asyncio
async def test_repeated_failed_logins_are_throttled_with_429(monkeypatch):
    _configure_login(monkeypatch)
    app = _app()
    async with _client(app) as client:
        for _ in range(dashboard_app.LOGIN_MAX_FAILED_ATTEMPTS):
            failed = await client.post(
                "/dashboard/api/auth/login",
                json={"username": "operator", "password": "not-the-password"},
            )
            assert failed.status_code == 401
        blocked = await client.post(
            "/dashboard/api/auth/login",
            json={"username": "operator", "password": "s3cret-login"},
        )
    assert blocked.status_code == 429
    assert blocked.headers["cache-control"] == "no-store"
    assert int(blocked.headers["retry-after"]) >= 1
    assert blocked.json()["error"]["code"] == "too_many_attempts"


@pytest.mark.asyncio
async def test_successful_login_resets_failed_attempt_bucket(monkeypatch):
    _configure_login(monkeypatch)
    app = _app()
    async with _client(app) as client:
        for _ in range(4):
            failed = await client.post(
                "/dashboard/api/auth/login",
                json={"username": "operator", "password": "wrong"},
            )
            assert failed.status_code == 401
        success = await client.post(
            "/dashboard/api/auth/login",
            json={"username": "operator", "password": "s3cret-login"},
        )
        assert success.status_code == 200
        for _ in range(4):
            failed = await client.post(
                "/dashboard/api/auth/login",
                json={"username": "operator", "password": "wrong-again"},
            )
            assert failed.status_code == 401
        recovered = await client.post(
            "/dashboard/api/auth/login",
            json={"username": "operator", "password": "s3cret-login"},
        )
    assert recovered.status_code == 200


@pytest.mark.asyncio
async def test_login_rejects_oversized_body_before_parsing(monkeypatch):
    _configure_login(monkeypatch)
    app = _app()
    async with _client(app) as client:
        response = await client.post(
            "/dashboard/api/auth/login",
            content=b" " * (dashboard_app.LOGIN_MAX_BODY_BYTES + 1),
            headers={"Content-Type": "application/json"},
        )
    assert response.status_code == 413
    assert response.json()["error"]["code"] == "payload_too_large"
    assert response.headers["cache-control"] == "no-store"


def test_login_limiter_state_is_bounded_and_expires():
    now = [100.0]
    limiter = dashboard_app._LoginAttemptLimiter(
        max_failures=2,
        window_seconds=10.0,
        max_tracked=2,
        clock=lambda: now[0],
    )
    for key in ("a", "b", "c", "d"):
        limiter.record_failure(key)
    assert len(limiter._failures) <= 2

    limiter.record_failure("c")
    assert limiter.retry_after("c") > 0
    now[0] += 11.0
    assert limiter.retry_after("c") == 0
