"""HTTP integration tests for the enterprise governance API and its guards."""

from __future__ import annotations

import time

import httpx
import pytest
from ultimate_agents.dashboard.app import DashboardApp
from ultimate_agents.enterprise import EnterpriseServices
from ultimate_agents.runtime_state import RuntimeState

OWNER_PASSWORD = "Owner-Console-Pass-2026!"
REMOTE = ("203.0.113.9", 44321)


@pytest.fixture
def app(tmp_path, monkeypatch):
    monkeypatch.setenv("DASHBOARD_USERNAME", "admin")
    monkeypatch.setenv("DASHBOARD_PASSWORD", OWNER_PASSWORD)
    for name in (
        "UC_DASHBOARD_TOKEN",
        "DASHBOARD_SESSION_SECRET",
        "DASHBOARD_SESSION_TTL_SECONDS",
        "UC_DASHBOARD_TRUST_LOCALHOST",
        "UC_DASHBOARD_ALLOW_OPEN_MUTATIONS",
    ):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("UC_RUNTIME_STATE_DIR", str(tmp_path / "runtime"))
    dashboard = DashboardApp(orchestrator=None, nats_publisher=None)
    state = RuntimeState(tmp_path / "enterprise-api.sqlite3", database_url="")
    dashboard._enterprise_services = EnterpriseServices(
        state,
        owner_username="admin",
        session_password=OWNER_PASSWORD,
        ttl_seconds=1800,
        password_iterations=1000,
    )
    dashboard._dashboard_password = OWNER_PASSWORD
    return dashboard


def _client(dashboard: DashboardApp) -> httpx.AsyncClient:
    transport = httpx.ASGITransport(app=dashboard._app, client=REMOTE)
    return httpx.AsyncClient(transport=transport, base_url="http://dashboard.test")


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def _login(client: httpx.AsyncClient, username: str, password: str) -> dict:
    response = await client.post(
        "/dashboard/api/auth/login", json={"username": username, "password": password}
    )
    assert response.status_code == 200, response.text
    return response.json()


async def _create_user(
    client: httpx.AsyncClient,
    owner_token: str,
    username: str,
    role_id: str,
    *,
    projects=None,
    password=None,
):
    body = {
        "username": username,
        "display_name": username.title(),
        "email": f"{username}@example.test",
        "bindings": [{"role_id": role_id, "projects": projects or ["*"]}],
    }
    if password is not None:
        body["password"] = password
    response = await client.post(
        "/dashboard/api/enterprise/access/users", json=body, headers=_auth(owner_token)
    )
    assert response.status_code == 201, response.text
    data = response.json()
    return data, (password or data.get("temporary_password"))


async def test_legacy_owner_login_managed_login_and_route_authorization(app):
    async with _client(app) as client:
        owner = await _login(client, "admin", OWNER_PASSWORD)
        assert owner["access_token"].startswith("ucs1.")
        assert owner["gateway_access_token"]  # owner may still refresh Gateway capability
        me = await client.get("/dashboard/api/enterprise/me", headers=_auth(owner["access_token"]))
        assert me.status_code == 200
        assert me.headers["cache-control"] == "no-store"
        principal = me.json()["principal"]
        assert principal["kind"] == "owner" and len(principal["permissions"]) == 16
        assert me.json()["auth_mode"] == "owner"

        created, temp = await _create_user(client, owner["access_token"], "viewer1", "viewer")
        assert created["username"] == "viewer1" and created["active"] is True
        assert created["temporary_password"] == temp and len(temp) >= 20
        assert "password_hash" not in created and "pbkdf2" not in str(created)
        # One-time temporary password is not shown by the list endpoint.
        listed = await client.get(
            "/dashboard/api/enterprise/access/users", headers=_auth(owner["access_token"])
        )
        assert listed.status_code == 200
        assert listed.json()["items"][0]["username"] == "viewer1"
        assert "temporary_password" not in listed.json()["items"][0]
        assert listed.json()["items"][0]["temporary_password_expires_at"] >= int(time.time()) + 60

        viewer = await _login(client, "viewer1", temp)
        assert viewer["auth_mode"] == "rbac"
        assert viewer["access_token"].startswith("uce1.")
        assert viewer["gateway_access_token"] is None
        assert viewer["must_change_password"] is True
        temporary_deadline = viewer["temporary_password_expires_at"]
        assert isinstance(temporary_deadline, int)
        assert int(time.time()) < temporary_deadline <= int(time.time()) + 72 * 60 * 60
        token = viewer["access_token"]
        assert (await client.get("/dashboard/api/auth/status", headers=_auth(token))).json()[
            "authenticated"
        ] is True
        viewer_me = await client.get("/dashboard/api/enterprise/me", headers=_auth(token))
        assert viewer_me.status_code == 200
        assert viewer_me.json()["auth_mode"] == "rbac"
        assert viewer_me.json()["principal"]["must_change_password"] is True
        assert viewer_me.json()["principal"]["temporary_password_expires_at"] == temporary_deadline
        assert set(viewer_me.json()["principal"]["permissions"]) == {
            "dashboard.read",
            "tasks.read",
            "realtime.read",
            "knowledge.read",
        }

        # A generated temporary credential opens only the identity/password and
        # logout paths. Every operational or governance API is fail-closed until
        # the user sets their own password, and each blocked call is audited.
        for method, path in (
            ("GET", "/dashboard/api/enterprise/knowledge/overview"),
            ("GET", "/dashboard/api/tasks"),
            ("POST", "/dashboard/api/tasks/submit"),
        ):
            blocked = await client.request(method, path, headers=_auth(token))
            assert blocked.status_code == 403, blocked.text
            assert blocked.json()["error"] == {
                "code": "password_change_required",
                "message": "A new password must be set before using this endpoint",
                "required_action": "change_password",
            }
        new_password = "V1ewer-Fresh!Pass-2026"
        weak_rotation = await client.post(
            "/dashboard/api/enterprise/access/me/password",
            json={"current_password": temp, "new_password": "viewer1"},
            headers=_auth(token),
        )
        assert weak_rotation.status_code == 400
        assert weak_rotation.json()["error"]["code"] == "weak_password"
        rotated = await client.post(
            "/dashboard/api/enterprise/access/me/password",
            json={"current_password": temp, "new_password": new_password},
            headers=_auth(token),
        )
        assert rotated.status_code == 200
        rotated_body = rotated.json()
        assert rotated_body["user"]["must_change_password"] is False
        assert rotated_body["user"]["temporary_password_expires_at"] is None
        assert rotated_body["access_token"] != token
        assert (
            await client.get("/dashboard/api/enterprise/me", headers=_auth(token))
        ).status_code == 401
        token = rotated_body["access_token"]
        rotated_me = await client.get("/dashboard/api/enterprise/me", headers=_auth(token))
        assert rotated_me.status_code == 200
        assert rotated_me.json()["principal"]["must_change_password"] is False
        assert rotated_me.json()["principal"]["temporary_password_expires_at"] is None
        old_credential = await client.post(
            "/dashboard/api/auth/login",
            json={"username": "viewer1", "password": temp},
        )
        assert old_credential.status_code == 401

        # Allowed baseline operations and read surfaces.
        for path in (
            "/dashboard/api/enterprise/knowledge/overview",
            "/dashboard/api/enterprise/knowledge/entries",
            "/dashboard/api/knowledge",
            "/dashboard/api/health",
            "/dashboard/api/tasks",
        ):
            response = await client.get(path, headers=_auth(token))
            assert response.status_code not in (401, 403), (
                path,
                response.status_code,
                response.text,
            )
        # Read surfaces outside the viewer role are denied by the guard.
        for path, permission in (
            ("/dashboard/api/repos", "runtime.read"),
            ("/dashboard/api/effects", "governance.read"),
            ("/dashboard/api/enterprise/access/users", "access.read"),
            ("/dashboard/api/enterprise/access/roles", "access.read"),
            ("/dashboard/api/enterprise/access/audit", "audit.read"),
            ("/openapi.json", None),
            ("/dashboard/api/not-a-real-route", None),
        ):
            response = await client.get(path, headers=_auth(token))
            assert response.status_code == 403, (path, response.status_code, response.text)
            error = response.json()["error"]
            assert error["code"] == "forbidden"
            if permission is not None:
                assert error["required_permission"] == permission
        denied_write = await client.post(
            "/dashboard/api/tasks/submit",
            json={"description": "viewer must not submit"},
            headers=_auth(token),
        )
        assert denied_write.status_code == 403
        assert denied_write.json()["error"]["required_permission"] == "tasks.manage"
        # The shared Gateway capability is reserved for the env owner account.
        gateway = await client.post("/dashboard/api/auth/gateway-token", headers=_auth(token))
        assert gateway.status_code == 403
        assert gateway.json()["error"]["code"] == "gateway_capability_owner_only"
        assert owner["gateway_access_token"] not in gateway.text
        assert "uce1." not in gateway.text

        # Audit trail is visible to the owner, includes denied attempts, and
        # never includes the generated plaintext credential or hash material.
        audit = await client.get(
            "/dashboard/api/enterprise/access/audit?limit=200",
            headers=_auth(owner["access_token"]),
        )
        assert audit.status_code == 200
        actions = [item["action"] for item in audit.json()["items"]]
        assert "access.user.created" in actions
        assert "auth.login" in actions
        assert "access.route.denied" in actions
        assert "auth.password_change.required" in actions
        assert "access.user.password_changed" in actions
        assert temp not in audit.text
        assert "pbkdf2_sha256" not in audit.text
        assert "password_hash" not in audit.text

        # Session revocation bumps the generation; the old browser token dies.
        revoked = await client.post(
            "/dashboard/api/enterprise/access/users/viewer1/revoke-sessions",
            json={},
            headers=_auth(owner["access_token"]),
        )
        assert revoked.status_code == 200
        stale = await client.get("/dashboard/api/enterprise/me", headers=_auth(token))
        assert stale.status_code == 401
        # The password still works for a fresh login after session revocation.
        again = await _login(client, "viewer1", new_password)
        assert again["access_token"] != token
        sibling = await _login(client, "viewer1", new_password)
        # Active sessions are individually registered and visible to access
        # readers, never exposing bearer tokens or password material.
        sessions = await client.get(
            "/dashboard/api/enterprise/access/sessions?username=viewer1",
            headers=_auth(owner["access_token"]),
        )
        assert sessions.status_code == 200
        session_items = sessions.json()["items"]
        assert sessions.json()["total"] == 2
        assert {item["username"] for item in session_items} == {"viewer1"}
        assert all(len(item["id"]) == 24 for item in session_items)
        assert all(item["user_agent"] for item in session_items)
        assert again["access_token"] not in sessions.text
        assert sibling["access_token"] not in sessions.text
        # Directory viewers cannot enumerate other sessions.
        assert (
            await client.get(
                "/dashboard/api/enterprise/access/sessions",
                headers=_auth(sibling["access_token"]),
            )
        ).status_code == 403
        # Logout revokes only the presented registered session: a sibling
        # browser remains signed in with the same generation.
        logout = await client.post(
            "/dashboard/api/auth/logout", headers=_auth(again["access_token"])
        )
        assert logout.status_code == 200 and logout.json()["revoked"] == 1
        assert (
            await client.get("/dashboard/api/enterprise/me", headers=_auth(again["access_token"]))
        ).status_code == 401
        assert (
            await client.get("/dashboard/api/enterprise/me", headers=_auth(sibling["access_token"]))
        ).status_code == 200
        after_logout = await client.get(
            "/dashboard/api/enterprise/access/sessions?username=viewer1",
            headers=_auth(owner["access_token"]),
        )
        assert after_logout.json()["total"] == 1
        sibling_session_id = after_logout.json()["items"][0]["id"]
        # Administrators can revoke one device without invalidating other
        # sessions or resetting the account credential.
        single = await client.delete(
            f"/dashboard/api/enterprise/access/sessions/{sibling_session_id}",
            headers=_auth(owner["access_token"]),
        )
        assert single.status_code == 200
        assert single.json() == {
            "revoked": True,
            "session_id": sibling_session_id,
            "username": "viewer1",
        }
        assert (
            await client.get("/dashboard/api/enterprise/me", headers=_auth(sibling["access_token"]))
        ).status_code == 401
        missing_session = await client.delete(
            f"/dashboard/api/enterprise/access/sessions/{sibling_session_id}",
            headers=_auth(owner["access_token"]),
        )
        assert missing_session.status_code == 404
        third = await _login(client, "viewer1", new_password)
        assert third["access_token"] != again["access_token"]


async def test_knowledge_management_api_full_lifecycle_and_scoped_roles(app):
    async with _client(app) as client:
        owner = await _login(client, "admin", OWNER_PASSWORD)
        owner_token = owner["access_token"]
        _, alice_pw = await _create_user(
            client,
            owner_token,
            "alice",
            "knowledge_author",
            projects=["atlas"],
            password="Auth0r-Strong!Pass",
        )
        _, rita_pw = await _create_user(
            client,
            owner_token,
            "rita",
            "knowledge_manager",
            projects=["atlas"],
            password="Rev1ew-Strong!Pass",
        )
        _, viewer_pw = await _create_user(
            client, owner_token, "vic", "viewer", password="V1ewer-Strong!Pass"
        )
        alice_token = (await _login(client, "alice", alice_pw))["access_token"]
        rita_token = (await _login(client, "rita", rita_pw))["access_token"]
        vic_token = (await _login(client, "vic", viewer_pw))["access_token"]

        # The role is project-scoped, including on management endpoints.
        forbidden_create = await client.post(
            "/dashboard/api/enterprise/knowledge/entries",
            json={"project_id": "payments", "title": "Payments note", "content": "Not allowed."},
            headers=_auth(alice_token),
        )
        assert forbidden_create.status_code == 403
        assert forbidden_create.json()["error"]["required_permission"] == "knowledge.write"
        assert forbidden_create.json()["error"]["project_id"] == "payments"
        no_roles = await client.get(
            "/dashboard/api/enterprise/access/roles", headers=_auth(alice_token)
        )
        assert no_roles.status_code == 403

        response = await client.post(
            "/dashboard/api/enterprise/knowledge/entries",
            json={
                "project_id": "atlas",
                "title": "Atlas release checklist",
                "summary": "Safe rollout",
                "content": "Run smoke tests before rollout. Roll back on failure.",
                "tags": ["release", "ops"],
                "change_note": "Initial draft",
            },
            headers=_auth(alice_token),
        )
        assert response.status_code == 201, response.text
        entry_id = response.json()["entry"]["id"]
        assert response.json()["entry"]["status"] == "draft"
        assert response.json()["revision"]["version"] == 1

        # Drafts are invisible to read-only viewers.
        viewer_list = await client.get(
            "/dashboard/api/enterprise/knowledge/entries", headers=_auth(vic_token)
        )
        assert viewer_list.status_code == 200 and viewer_list.json()["total"] == 0
        assert (
            await client.get(
                f"/dashboard/api/enterprise/knowledge/entries/{entry_id}", headers=_auth(vic_token)
            )
        ).status_code == 404

        patched = await client.patch(
            f"/dashboard/api/enterprise/knowledge/entries/{entry_id}",
            json={
                "content": (
                    "Run smoke tests and verify the canary before rollout. Roll back on failure."
                ),
                "change_note": "Clarify canary",
                "expected_version": 1,
            },
            headers=_auth(alice_token),
        )
        assert patched.status_code == 200
        assert "canary" in patched.json()["revision"]["content"]
        stale = await client.patch(
            f"/dashboard/api/enterprise/knowledge/entries/{entry_id}",
            json={"title": "Stale edit", "expected_version": 99},
            headers=_auth(alice_token),
        )
        assert stale.status_code == 409 and stale.json()["error"]["code"] == "revision_conflict"
        submitted = await client.post(
            f"/dashboard/api/enterprise/knowledge/entries/{entry_id}/submit",
            json={"expected_version": 1},
            headers=_auth(alice_token),
        )
        assert submitted.status_code == 200 and submitted.json()["entry"]["status"] == "in_review"
        no_review = await client.post(
            f"/dashboard/api/enterprise/knowledge/entries/{entry_id}/review",
            json={"decision": "approve"},
            headers=_auth(alice_token),
        )
        assert no_review.status_code == 403
        assert no_review.json()["error"]["required_permission"] == "knowledge.review"
        approved = await client.post(
            f"/dashboard/api/enterprise/knowledge/entries/{entry_id}/review",
            json={"decision": "approve", "note": "Verified steps", "expected_version": 1},
            headers=_auth(rita_token),
        )
        assert approved.status_code == 200 and approved.json()["entry"]["status"] == "approved"
        no_publish = await client.post(
            f"/dashboard/api/enterprise/knowledge/entries/{entry_id}/publish",
            json={"expected_version": 1},
            headers=_auth(alice_token),
        )
        assert no_publish.status_code == 403
        published = await client.post(
            f"/dashboard/api/enterprise/knowledge/entries/{entry_id}/publish",
            json={"expected_version": 1},
            headers=_auth(rita_token),
        )
        assert published.status_code == 200 and published.json()["entry"]["published_version"] == 1

        live = await client.get(
            f"/dashboard/api/enterprise/knowledge/entries/{entry_id}", headers=_auth(vic_token)
        )
        assert live.status_code == 200 and live.json()["revision"]["status"] == "published"
        assert live.json()["entry"]["published_version"] == 1
        search = await client.get(
            "/dashboard/api/enterprise/knowledge/search",
            params={"q": "canary", "project_id": "atlas"},
            headers=_auth(vic_token),
        )
        assert search.status_code == 200
        assert search.json()["items"][0]["entry_id"] == entry_id
        assert "canary" in search.json()["items"][0]["snippet"].lower()
        scoped_search_denied = await client.get(
            "/dashboard/api/enterprise/knowledge/search",
            params={"q": "canary", "project_id": "payments"},
            headers=_auth(vic_token),
        )
        assert scoped_search_denied.status_code == 200
        # vic is global viewer; use alice for project-scope denial.
        project_denied = await client.get(
            "/dashboard/api/enterprise/knowledge/search",
            params={"q": "canary", "project_id": "payments"},
            headers=_auth(alice_token),
        )
        assert project_denied.status_code == 403

        # Publish v2 through rejection, revision and another approval.
        v2 = await client.patch(
            f"/dashboard/api/enterprise/knowledge/entries/{entry_id}",
            json={
                "title": "Atlas release checklist v2",
                "content": "Run smoke, canary bake and load tests. Roll back on failure.",
                "change_note": "Add load tests",
                "expected_version": 1,
            },
            headers=_auth(alice_token),
        )
        assert v2.status_code == 200 and v2.json()["entry"]["working_revision"] == 2
        assert v2.json()["entry"]["published_version"] == 1
        still_v1 = await client.get(
            f"/dashboard/api/enterprise/knowledge/entries/{entry_id}", headers=_auth(vic_token)
        )
        assert still_v1.json()["revision"]["version"] == 1
        await client.post(
            f"/dashboard/api/enterprise/knowledge/entries/{entry_id}/submit",
            json={"expected_version": 2},
            headers=_auth(alice_token),
        )
        rejected = await client.post(
            f"/dashboard/api/enterprise/knowledge/entries/{entry_id}/review",
            json={"decision": "reject", "note": "Attach load-test evidence"},
            headers=_auth(rita_token),
        )
        assert rejected.status_code == 200
        assert rejected.json()["entry"]["status"] == "rejected"
        assert rejected.json()["entry"]["published_version"] == 1
        await client.patch(
            f"/dashboard/api/enterprise/knowledge/entries/{entry_id}",
            json={
                "content": (
                    "Run smoke, canary bake, load tests and evidence capture. Roll back on failure."
                ),
                "change_note": "Address review",
                "expected_version": 2,
            },
            headers=_auth(alice_token),
        )
        await client.post(
            f"/dashboard/api/enterprise/knowledge/entries/{entry_id}/submit",
            json={"expected_version": 2},
            headers=_auth(alice_token),
        )
        await client.post(
            f"/dashboard/api/enterprise/knowledge/entries/{entry_id}/review",
            json={"decision": "approve", "note": "Evidence attached"},
            headers=_auth(rita_token),
        )
        published_v2 = await client.post(
            f"/dashboard/api/enterprise/knowledge/entries/{entry_id}/publish",
            json={"expected_version": 2},
            headers=_auth(rita_token),
        )
        assert published_v2.status_code == 200
        assert published_v2.json()["entry"]["published_version"] == 2
        history = await client.get(
            f"/dashboard/api/enterprise/knowledge/entries/{entry_id}/revisions",
            headers=_auth(vic_token),
        )
        statuses = {item["version"]: item["status"] for item in history.json()["items"]}
        assert statuses == {1: "superseded", 2: "published"}
        old_revision = await client.get(
            f"/dashboard/api/enterprise/knowledge/entries/{entry_id}/revisions/1",
            headers=_auth(vic_token),
        )
        assert old_revision.status_code == 200 and "smoke tests" in old_revision.json()["content"]

        archived = await client.post(
            f"/dashboard/api/enterprise/knowledge/entries/{entry_id}/archive",
            json={"reason": "Retired runbook", "expected_version": 2},
            headers=_auth(rita_token),
        )
        assert archived.status_code == 200 and archived.json()["entry"]["status"] == "archived"
        after_archive = await client.get(
            "/dashboard/api/enterprise/knowledge/search",
            params={"q": "canary"},
            headers=_auth(vic_token),
        )
        assert after_archive.status_code == 200 and after_archive.json()["total_matches"] == 0
        assert (
            await client.get(
                f"/dashboard/api/enterprise/knowledge/entries/{entry_id}", headers=_auth(vic_token)
            )
        ).status_code == 404
        restored = await client.post(
            f"/dashboard/api/enterprise/knowledge/entries/{entry_id}/restore",
            json={"expected_version": 2},
            headers=_auth(rita_token),
        )
        assert restored.status_code == 200 and restored.json()["entry"]["status"] == "published"
        assert restored.json()["entry"]["published_version"] == 2
        overview = await client.get(
            "/dashboard/api/enterprise/knowledge/overview", headers=_auth(vic_token)
        )
        assert overview.status_code == 200 and overview.json()["total"] == 1
        assert overview.json()["by_status"]["published"] == 1

        owner_audit = await client.get(
            "/dashboard/api/enterprise/access/audit?action=knowledge.revision.published&limit=20",
            headers=_auth(owner_token),
        )
        assert owner_audit.status_code == 200
        assert len(owner_audit.json()["items"]) == 2
        assert "load tests" not in owner_audit.text
        assert "Run smoke" not in owner_audit.text


async def test_api_validation_limits_self_service_password_and_error_shapes(app):
    async with _client(app) as client:
        owner = await _login(client, "admin", OWNER_PASSWORD)
        token = owner["access_token"]

        async def post(path: str, body, *, auth_token: str = token, raw: bool = False):
            headers = _auth(auth_token)
            if raw:
                return await client.post(path, content=body, headers=headers)
            return await client.post(path, json=body, headers=headers)

        unknown = await post(
            "/dashboard/api/enterprise/access/users",
            {"username": "typo-user", "password": "Str0ng-Pass!abcd", "nickname": "typo"},
        )
        assert unknown.status_code == 400 and unknown.json()["error"]["code"] == "unknown_field"
        weak = await post(
            "/dashboard/api/enterprise/access/users",
            {"username": "weak-user", "password": "password-password", "bindings": []},
        )
        assert weak.status_code == 400 and weak.json()["error"]["code"] == "weak_password"
        bad_json = await post("/dashboard/api/enterprise/access/users", "{not-json", raw=True)
        assert bad_json.status_code == 400 and bad_json.json()["error"]["code"] == "invalid_request"
        array_body = await post("/dashboard/api/enterprise/access/users", "[1,2,3]", raw=True)
        assert (
            array_body.status_code == 400
            and array_body.json()["error"]["code"] == "invalid_request"
        )
        huge = await post(
            "/dashboard/api/enterprise/knowledge/entries",
            {"project_id": "atlas", "title": "Huge", "content": "x" * 400_000},
        )
        assert huge.status_code == 413 and huge.json()["error"]["code"] == "payload_too_large"

        owner_self_change = await post(
            "/dashboard/api/enterprise/access/me/password",
            {"current_password": OWNER_PASSWORD, "new_password": "Other-Owner-Pass!99"},
        )
        assert owner_self_change.status_code == 400
        assert owner_self_change.json()["error"]["code"] == "owner_password_managed_externally"
        bad_token = await client.get(
            "/dashboard/api/enterprise/me", headers=_auth("uce1.invalid.signature")
        )
        assert bad_token.status_code == 401

        created, temporary = await _create_user(
            client, token, "selfie", "knowledge_author", projects=["atlas"]
        )
        selfie = await _login(client, "selfie", temporary)
        selfie_token = selfie["access_token"]
        wrong_current = await post(
            "/dashboard/api/enterprise/access/me/password",
            {"current_password": "Wrong-Current-Pass!1", "new_password": "Fresh-Rotate-Pass!88"},
            auth_token=selfie_token,
        )
        assert wrong_current.status_code == 403
        assert wrong_current.json()["error"]["code"] == "invalid_current_password"
        rotated = await post(
            "/dashboard/api/enterprise/access/me/password",
            {"current_password": temporary, "new_password": "Fresh-Rotate-Pass!88"},
            auth_token=selfie_token,
        )
        assert rotated.status_code == 200
        new_token = rotated.json()["access_token"]
        assert new_token.startswith("uce1.") and new_token != selfie_token
        assert (
            await client.get("/dashboard/api/enterprise/me", headers=_auth(selfie_token))
        ).status_code == 401
        assert (
            await client.get("/dashboard/api/enterprise/me", headers=_auth(new_token))
        ).status_code == 200
        assert (
            await client.post(
                "/dashboard/api/auth/login", json={"username": "selfie", "password": temporary}
            )
        ).status_code == 401
        assert (
            await client.post(
                "/dashboard/api/auth/login",
                json={"username": "selfie", "password": "Fresh-Rotate-Pass!88"},
            )
        ).status_code == 200

        empty_query = await client.get(
            "/dashboard/api/enterprise/knowledge/search", params={"q": ""}, headers=_auth(token)
        )
        assert (
            empty_query.status_code == 400
            and empty_query.json()["error"]["code"] == "invalid_query"
        )
        for bad_raw in ("abc", "²", "٢"):
            bad_version = await client.get(
                f"/dashboard/api/enterprise/knowledge/entries/kb_000000000000/revisions/{bad_raw}",
                headers=_auth(token),
            )
            assert (
                bad_version.status_code == 400
                and bad_version.json()["error"]["code"] == "invalid_version"
            )
        missing = await client.get(
            "/dashboard/api/enterprise/knowledge/entries/kb_000000000000", headers=_auth(token)
        )
        assert missing.status_code == 404
        assert set(missing.json()["error"]) >= {"code", "message"}
        assert "Cache-Control" in missing.headers

        # Self-review through HTTP is a stable domain code, not a generic 500.
        rita, rita_pw = await _create_user(
            client,
            token,
            "rita",
            "knowledge_manager",
            projects=["atlas"],
            password="Rev1ew-Strong!Pass",
        )
        rita_token = (await _login(client, "rita", rita_pw))["access_token"]
        entry = await post(
            "/dashboard/api/enterprise/knowledge/entries",
            {"project_id": "atlas", "title": "Self review", "content": "Must be denied."},
            auth_token=rita_token,
        )
        entry_id = entry.json()["entry"]["id"]
        await post(
            f"/dashboard/api/enterprise/knowledge/entries/{entry_id}/submit",
            {},
            auth_token=rita_token,
        )
        self_review = await post(
            f"/dashboard/api/enterprise/knowledge/entries/{entry_id}/review",
            {"decision": "approve"},
            auth_token=rita_token,
        )
        assert self_review.status_code == 403
        assert self_review.json()["error"]["code"] == "self_review_forbidden"

        # A disabled account is refused at login and existing sessions die.
        disabled = await client.patch(
            "/dashboard/api/enterprise/access/users/selfie",
            json={"active": False},
            headers=_auth(token),
        )
        assert disabled.status_code == 200 and disabled.json()["active"] is False
        assert (
            await client.get("/dashboard/api/enterprise/me", headers=_auth(new_token))
        ).status_code == 401
        assert (
            await client.post(
                "/dashboard/api/auth/login",
                json={"username": "selfie", "password": "Fresh-Rotate-Pass!88"},
            )
        ).status_code == 401
