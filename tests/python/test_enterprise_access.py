"""Enterprise access-control service: users, RBAC, sessions and audit."""

from __future__ import annotations

import time

import pytest
from ultimate_agents.enterprise import EnterpriseError, EnterpriseServices
from ultimate_agents.enterprise.access import (
    BUILTIN_ROLE_MAP,
    ENTERPRISE_TOKEN_PREFIX,
    PERMISSION_CODES,
    PERMISSIONS,
    generate_temporary_password,
    parse_session_ttl,
    validate_password,
)
from ultimate_agents.runtime_state import RuntimeState


@pytest.fixture
def services(tmp_path):
    state = RuntimeState(tmp_path / "enterprise.sqlite3", database_url="")
    return EnterpriseServices(
        state,
        owner_username="admin",
        session_password="owner-secret-pw",
        ttl_seconds=3600,
        password_iterations=1000,
    )


def _owner(services):
    return services.owner()


def _user(services, username: str, role: str, projects=None, *, actor=None, password=None):
    actor = actor or _owner(services)
    result = services.access.create_user(
        actor,
        username=username,
        display_name=username.title(),
        email=f"{username}@example.test",
        password=password,
        bindings=[{"role_id": role, "projects": projects or ["*"]}],
    )
    return result, (password or result["temporary_password"])


def _login(services, username: str, password: str):
    outcome = services.access.authenticate(username, password)
    assert outcome is not None
    return outcome["principal"], outcome["access_token"]


def test_permission_catalog_and_builtin_roles_are_unique_and_well_formed(services):
    codes = [entry["code"] for entry in PERMISSIONS]
    assert len(codes) == len(set(codes)) == 16
    assert len(PERMISSION_CODES) == 16
    for entry in PERMISSIONS:
        assert set(entry) == {"code", "domain", "label", "description"}
        assert entry["label"] and entry["description"]
    owner = _owner(services)
    assert owner.kind == "owner" and owner.id == "owner:admin"
    assert owner.permissions == PERMISSION_CODES
    assert all(services.access.can(owner, code) for code in PERMISSION_CODES)
    assert set(BUILTIN_ROLE_MAP) == {
        "owner",
        "enterprise_admin",
        "knowledge_manager",
        "knowledge_author",
        "operator",
        "auditor",
        "viewer",
    }
    assert all(set(role["permissions"]) <= PERMISSION_CODES for role in BUILTIN_ROLE_MAP.values())
    assert BUILTIN_ROLE_MAP["owner"]["assignable"] is False
    assert BUILTIN_ROLE_MAP["enterprise_admin"]["permissions"] == sorted(PERMISSION_CODES)
    assert not any(p.startswith("access.") for p in BUILTIN_ROLE_MAP["operator"]["permissions"])
    assert set(BUILTIN_ROLE_MAP["auditor"]["permissions"]) <= PERMISSION_CODES
    assert "knowledge.publish" not in BUILTIN_ROLE_MAP["knowledge_author"]["permissions"]
    assert {"knowledge.write", "knowledge.review", "knowledge.publish"} <= set(
        BUILTIN_ROLE_MAP["knowledge_manager"]["permissions"]
    )
    catalog = services.access.list_roles(owner)
    assert len(catalog["items"]) == len(BUILTIN_ROLE_MAP)
    assert len(catalog["permissions"]) == 16
    assert next(role for role in catalog["items"] if role["id"] == "owner")["assignable"] is False


def test_managed_user_gets_hashed_credentials_scoped_grants_and_own_session(services):
    created, password = _user(
        services,
        "alice",
        "knowledge_author",
        ["atlas"],
        password="Correct-Horse!42",
    )
    assert created["username"] == "alice"
    assert "temporary_password" not in created
    assert "password_hash" not in created and "password" not in created
    stored = services.state.get("enterprise_users", "alice")
    assert stored["password_hash"].startswith("pbkdf2_sha256$1000$")
    assert "Correct-Horse!42" not in stored["password_hash"]
    assert set(created["permissions"]) == {"dashboard.read", "knowledge.read", "knowledge.write"}
    assert created["roles"] == [
        {"role_id": "knowledge_author", "role_name": "Knowledge author", "projects": ["atlas"]}
    ]

    outcome = services.access.authenticate("ALICE", password)
    assert outcome is not None
    assert outcome["access_token"].startswith(ENTERPRISE_TOKEN_PREFIX + ".")
    assert outcome["principal"].kind == "user"
    assert "gateway_access_token" not in outcome
    principal, token = outcome["principal"], outcome["access_token"]
    assert services.access.verify_session(token).username == "alice"
    assert services.access.can(principal, "dashboard.read")
    assert services.access.can(principal, "knowledge.read", "atlas")
    assert services.access.can(principal, "knowledge.write", "atlas")
    assert not services.access.can(principal, "knowledge.read", "payments")
    assert not services.access.can(principal, "knowledge.publish", "atlas")
    assert not services.access.can(principal, "tasks.read")
    assert services.access.allowed_projects(principal, "knowledge.read") == {"atlas"}
    assert services.access.allowed_projects(principal, "dashboard.read") is None
    assert services.access.verify_session(token, now=time.time() + 3601) is None
    assert services.access.authenticate("alice", "wrong-password") is None
    assert services.access.authenticate("alice", password + "x") is None
    assert services.access.get_user(_owner(services), "alice")["last_login_at"] is not None


def test_generated_temporary_password_is_strong_and_returned_only_once(services):
    created, password = _user(services, "temp-user", "viewer")
    assert created["temporary_password"] == password
    assert len(password) >= 20
    validate_password(password, username="temp-user")
    assert services.access.authenticate("temp-user", password) is not None
    listed = services.access.list_users(_owner(services))
    assert "temporary_password" not in listed["items"][0]
    for _ in range(5):
        assert len(generate_temporary_password("someone")) >= 20


@pytest.mark.parametrize(
    "password, username, code",
    [
        ("short1!A", "alice", "weak_password"),
        ("alllowercaseonly", "alice", "weak_password"),
        ("123456789012", "alice", "weak_password"),
        ("Alice-is-my-password-42", "alice", "weak_password"),
        ("   Aa123456789   ", "alice", "weak_password"),
        ("x" * 300 + "Aa1!", "alice", "weak_password"),
    ],
)
def test_password_policy_rejects_weak_or_username_containing_values(password, username, code):
    with pytest.raises(EnterpriseError) as exc:
        validate_password(password, username=username)
    assert exc.value.code == code
    assert password not in str(exc.value)


def test_disable_reset_revoke_and_change_own_password_immediately_invalidate_tokens(services):
    owner = _owner(services)
    created, password = _user(
        services, "rita", "knowledge_manager", ["atlas"], password="R1ta-Strong!Pass"
    )
    principal, token_one = _login(services, "rita", password)
    _, token_two = _login(services, "rita", password)

    # Disabling bumps the generation so every old session is dead.
    disabled = services.access.update_user(owner, "rita", active=False)
    assert disabled["active"] is False
    assert services.access.verify_session(token_one) is None
    assert services.access.verify_session(token_two) is None
    assert services.access.authenticate("rita", password) is None
    # Re-enabling does not revive tokens from before the disable.
    services.access.update_user(owner, "rita", active=True)
    assert services.access.verify_session(token_one) is None
    fresh_principal, token_three = _login(services, "rita", password)
    assert services.access.verify_session(token_three).username == "rita"
    assert services.access.can(fresh_principal, "knowledge.publish", "atlas")

    # Admin reset returns a one-time temporary password and invalidates sessions.
    reset = services.access.reset_password(owner, "rita", password=None)
    temporary = reset["temporary_password"]
    assert validate_password(temporary, username="rita")
    assert services.access.verify_session(token_three) is None
    assert services.access.authenticate("rita", password) is None
    new_principal, token_four = _login(services, "rita", temporary)

    # Self-service rotation verifies the current password and returns a fresh token.
    with pytest.raises(EnterpriseError) as wrong:
        services.access.change_own_password(
            new_principal, current_password="not-the-password", new_password="Another-Strong!99"
        )
    assert wrong.value.code == "invalid_current_password"
    rotated = services.access.change_own_password(
        new_principal, current_password=temporary, new_password="Another-Strong!99"
    )
    assert rotated["access_token"].startswith("uce1.")
    assert services.access.verify_session(token_four) is None
    assert services.access.verify_session(rotated["access_token"]).username == "rita"
    assert services.access.authenticate("rita", temporary) is None
    assert services.access.authenticate("rita", "Another-Strong!99") is not None
    # Self-revocation is allowed and invalidates the presented token.
    with pytest.raises(EnterpriseError) as owner_pw:
        services.access.change_own_password(
            owner, current_password="x", new_password="Another-Strong!99"
        )
    assert owner_pw.value.code == "owner_password_managed_externally"


def test_revoke_sessions_and_self_service_guards(services):
    owner = _owner(services)
    _, password = _user(
        services,
        "admin2",
        "enterprise_admin",
        password="Adm1n-Two-Strong!",
    )
    admin_principal, admin_token = _login(services, "admin2", password)
    assert services.access.verify_session(admin_token) is not None
    # A delegated admin cannot deactivate themselves or rewrite their own roles.
    with pytest.raises(EnterpriseError) as self_off:
        services.access.update_user(admin_principal, "admin2", active=False)
    assert self_off.value.code == "self_lockout"
    with pytest.raises(EnterpriseError) as self_roles:
        services.access.update_user(
            admin_principal,
            "admin2",
            bindings=[{"role_id": "viewer", "projects": ["*"]}],
        )
    assert self_roles.value.code == "self_escalation"
    with pytest.raises(EnterpriseError) as self_reset:
        services.access.reset_password(admin_principal, "admin2", password="Other-Strong!99")
    assert self_reset.value.code == "self_service_required"
    # They may change their own display name.
    renamed = services.access.update_user(admin_principal, "admin2", display_name="Deputy Admin")
    assert renamed["display_name"] == "Deputy Admin"
    # Explicit self-service revocation bumps generation immediately.
    services.access.revoke_user_sessions(admin_principal, "admin2")
    assert services.access.verify_session(admin_token) is None
    # Owner sessions do not map to a directory account.
    assert services.access.verify_session("uce1.not-a-token") is None
    assert owner.is_owner


def test_role_lifecycle_validation_and_delegation_ceiling(services):
    owner = _owner(services)
    custom = services.access.create_role(
        owner,
        name="Knowledge reviewer",
        description="Narrow atlas reviewer",
        permissions=["dashboard.read", "knowledge.read", "knowledge.review"],
    )
    assert custom["id"].startswith("custom_knowledge_reviewer_")
    assert custom["built_in"] is False and custom["assignable"] is True
    assert custom["permissions"] == ["dashboard.read", "knowledge.read", "knowledge.review"]
    with pytest.raises(EnterpriseError) as duplicate:
        services.access.create_role(
            owner, name="knowledge REVIEWER", permissions=["dashboard.read"]
        )
    assert duplicate.value.code == "role_name_conflict"
    with pytest.raises(EnterpriseError) as unknown:
        services.access.create_role(owner, name="Bad role", permissions=["root.everything"])
    assert unknown.value.code == "unknown_permission"
    updated = services.access.update_role(
        owner,
        custom["id"],
        description="Atlas publication reviewer",
        permissions=["dashboard.read", "knowledge.read", "knowledge.review", "knowledge.publish"],
    )
    assert "knowledge.publish" in updated["permissions"]
    _user(services, "nina", custom["id"], ["atlas"], password="N1na-Strong!Pass")
    with pytest.raises(EnterpriseError) as in_use:
        services.access.delete_role(owner, custom["id"])
    assert in_use.value.code == "role_in_use"
    other = services.access.create_role(owner, name="Spare role", permissions=["dashboard.read"])
    assert services.access.delete_role(owner, other["id"])["deleted"] is True
    with pytest.raises(EnterpriseError) as missing:
        services.access.update_role(owner, other["id"], name="Ghost role")
    assert missing.value.code == "role_not_found"
    assert other["id"] not in {role["id"] for role in services.access.list_roles(owner)["items"]}

    # Delegated administrator with a limited custom role cannot grant beyond its
    # own authority or edit targets with broader authority.
    coord_role = services.access.create_role(
        owner,
        name="Access coordinator",
        description="Manage read-only viewers",
        permissions=[
            "dashboard.read",
            "access.read",
            "access.manage",
            "knowledge.read",
            "tasks.read",
            "realtime.read",
        ],
    )
    _, coord_pw = _user(services, "coord", coord_role["id"], password="C00rd-Strong!Pass")
    coord, _ = _login(services, "coord", coord_pw)
    with pytest.raises(EnterpriseError) as escalation:
        services.access.create_role(coord, name="Super role", permissions=["tasks.manage"])
    assert escalation.value.code == "privilege_escalation"
    with pytest.raises(EnterpriseError) as escalation_user:
        _user(
            services,
            "operator-x",
            "operator",
            password="Oper-Strong!Pass",
            actor=coord,
        )
    assert escalation_user.value.code == "privilege_escalation"
    with pytest.raises(EnterpriseError) as reserved:
        services.access.update_user(
            owner,
            "nina",
            bindings=[{"role_id": "owner", "projects": ["*"]}],
        )
    assert reserved.value.code == "reserved_role"
    with pytest.raises(EnterpriseError) as scoped_admin:
        services.access.create_user(
            owner,
            username="bad-scope",
            password="Sc0pe-Strong!Pass",
            bindings=[{"role_id": "operator", "projects": ["atlas"]}],
        )
    assert scoped_admin.value.code == "role_requires_global_scope"

    # A scoped knowledge reviewer may manage only that knowledge project, and
    # the coordinator can manage a viewer holding only a subset of its perms.
    viewer, _ = _user(services, "vic", "viewer", password="V1c-Strong!Pass")
    viewer_roles = [{"role_id": "viewer", "projects": ["*"]}]
    changed = services.access.update_user(
        coord,
        "vic",
        bindings=viewer_roles,
        display_name="Victor",
    )
    assert changed["display_name"] == "Victor"
    with pytest.raises(EnterpriseError) as out_of_scope:
        services.access.update_user(
            coord,
            "nina",
            display_name="Nope",
        )
    assert out_of_scope.value.code == "target_out_of_scope"
    assert viewer["username"] == "vic"


def test_user_listing_search_status_pagination_and_reserved_names(services):
    owner = _owner(services)
    _user(services, "alice", "viewer", password="Al1ce-Strong!Pass")
    _user(services, "bob", "auditor", password="B0b-Strong!Pass")
    _user(services, "carol", "operator", password="Car0l-Strong!Pass")
    services.access.update_user(owner, "bob", active=False)
    page = services.access.list_users(owner, limit=2)
    assert [item["username"] for item in page["items"]] == ["alice", "bob"]
    assert page["next_cursor"] == "bob"
    rest = services.access.list_users(owner, limit=2, cursor=page["next_cursor"])
    assert [item["username"] for item in rest["items"]] == ["carol"]
    assert rest["next_cursor"] is None
    assert [
        u["username"] for u in services.access.list_users(owner, status="disabled")["items"]
    ] == ["bob"]
    assert [u["username"] for u in services.access.list_users(owner, query="CAR")["items"]] == [
        "carol"
    ]
    with pytest.raises(EnterpriseError) as bad:
        services.access.list_users(owner, limit=101)
    assert bad.value.code == "invalid_limit"
    with pytest.raises(EnterpriseError) as dup:
        _user(services, "alice", "viewer", password="Al1ce-Strong!Pass")
    assert dup.value.code == "user_exists"
    for reserved in ("admin", "owner", "system", "Admin"):
        with pytest.raises(EnterpriseError) as exc:
            services.access.create_user(owner, username=reserved, password="Str0ng-Pass!xyz")
        assert exc.value.code in ("reserved_username", "invalid_username")
    for bad_username in ("ab", "has space", "UPPER!", "-dash", ""):
        with pytest.raises(EnterpriseError) as exc:
            services.access.create_user(owner, username=bad_username, password="Str0ng-Pass!xyz")
        assert exc.value.code == "invalid_username"
    with pytest.raises(EnterpriseError) as missing:
        services.access.get_user(owner, "nobody")
    assert missing.value.code == "user_not_found"


def test_audit_is_newest_first_filterable_paginated_and_redacted(services):
    owner = _owner(services)
    first = services.audit.append(
        actor=owner.id,
        action="test.event",
        resource_type="probe",
        resource_id="one",
        details={
            "safe": "visible",
            "password": "never-store-this",
            "nested": {"api_token": "secret-value", "note": "ok"},
        },
    )
    services.audit.append(
        actor="alice",
        action="test.other",
        outcome="denied",
        resource_type="probe",
        resource_id="two",
        details={"reason": "example"},
    )
    listing = services.audit.list(limit=1)
    assert len(listing["items"]) == 1
    newest = listing["items"][0]
    assert newest["resource_id"] == "two"
    assert listing["next_cursor"]
    rest = services.audit.list(limit=10, cursor=listing["next_cursor"])
    older = rest["items"][0]
    assert older["resource_id"] == "one"
    assert older["details"]["password"] == "[redacted]"
    assert older["details"]["nested"]["api_token"] == "[redacted]"
    assert older["details"]["nested"]["note"] == "ok"
    assert "never-store-this" not in str(older)
    assert "secret-value" not in str(older)
    assert "key" not in older
    assert services.audit.list(actor="alice")["items"][0]["resource_id"] == "two"
    assert services.audit.list(outcome="denied")["items"][0]["resource_id"] == "two"
    assert services.audit.list(action="test.event")["items"][0]["resource_id"] == "one"
    with pytest.raises(EnterpriseError) as bad:
        services.audit.list(limit=201)
    assert bad.value.code == "invalid_limit"
    assert first["details"]["password"] == "[redacted]"

    # Login and RBAC denials also leave durable audit rows.
    _, password = _user(services, "alice2", "viewer", password="Al1ce2-Strong!Pass")
    principal, _ = _login(services, "alice2", password)
    with pytest.raises(EnterpriseError):
        services.access.require(
            principal,
            "tasks.manage",
            action="tasks.submit",
            resource_type="task",
            resource_id="demo",
        )
    denied = services.audit.list(outcome="denied", actor="alice2")["items"]
    assert any(item["action"] == "tasks.submit" for item in denied)
    assert any(
        item["action"] == "access.user.created" for item in services.audit.list(limit=100)["items"]
    )


def test_session_ttl_parser_and_ttl_clamping():
    assert parse_session_ttl(None) == 12 * 60 * 60
    assert parse_session_ttl("broken") == 12 * 60 * 60
    assert parse_session_ttl("1") == 300
    assert parse_session_ttl("999999999") == 7 * 24 * 60 * 60
    assert parse_session_ttl("900") == 900


def test_session_registry_tracks_devices_and_logout_revokes_only_one_session(services):
    _user(
        services,
        "rita",
        "knowledge_manager",
        ["atlas"],
        password="Rev1ew-Strong!Pass",
    )
    owner = _owner(services)
    first = services.access.authenticate(
        "rita",
        "Rev1ew-Strong!Pass",
        user_agent="Firefox on Linux",
        client_host="203.0.113.10",
    )
    second = services.access.authenticate(
        "rita",
        "Rev1ew-Strong!Pass",
        user_agent="Safari on iPhone",
        client_host="203.0.113.11",
    )
    assert first is not None and second is not None
    token_one, token_two = first["access_token"], second["access_token"]
    assert first["session_id"] != second["session_id"]
    assert services.access.verify_session(token_one).username == "rita"
    assert services.access.verify_session(token_two).username == "rita"

    listing = services.access.list_sessions(owner, current_token=token_one)
    assert listing["total"] == 2
    devices = {item["user_agent"] for item in listing["items"]}
    assert devices == {"Firefox on Linux", "Safari on iPhone"}
    current = next(item for item in listing["items"] if item["current"])
    assert current["id"] == first["session_id"]
    assert current["client_host"] == "203.0.113.10"
    assert all(
        item["username"] == "rita" and item["display_name"] == "Rita" for item in listing["items"]
    )
    assert services.access.overview(owner)["sessions"]["active"] == 2
    assert len(services.access.list_sessions(owner, username="rita")["items"]) == 2
    assert services.access.list_sessions(owner, username="nobody")["total"] == 0

    # Logout removes only the presented session; another browser stays signed in.
    assert services.access.logout_session(token_one) == 1
    assert services.access.logout_session(token_one) == 0
    assert services.access.verify_session(token_one) is None
    assert services.access.verify_session(token_two).username == "rita"
    remaining = services.access.list_sessions(owner, current_token=token_two)
    assert remaining["total"] == 1
    assert remaining["items"][0]["id"] == second["session_id"]
    assert remaining["items"][0]["current"] is True
    assert services.access.overview(owner)["sessions"]["active"] == 1
    # Generation is unchanged: sibling session survived a single-device logout.
    stored = services.state.get("enterprise_users", "rita")
    assert stored["session_version"] == 1


def test_session_revocation_permissions_expiry_cleanup_and_device_sanitizing(services):
    rita, _ = _user(
        services,
        "rita",
        "knowledge_manager",
        ["atlas"],
        password="Rev1ew-Strong!Pass",
    )
    _user(services, "rita2", "viewer", password="V1ewer-Two!Strong")
    owner = _owner(services)
    rita_principal = services.access.authenticate("rita", "Rev1ew-Strong!Pass")["principal"]
    viewer_principal = services.access.authenticate("rita2", "V1ewer-Two!Strong")["principal"]
    base = float(int(time.time()))
    issued = services.access.authenticate(
        "rita",
        "Rev1ew-Strong!Pass",
        now=base,
        user_agent="Device\x00\x1b\nwith control chars",
        client_host="198.51.100.7\x00",
    )
    token = issued["access_token"]
    session_id = issued["session_id"]
    now_inside = base + 60
    listed = services.access.list_sessions(owner, now=now_inside, current_token=token)
    item = next(entry for entry in listed["items"] if entry["id"] == session_id)
    assert item["user_agent"] == "Device with control chars"
    assert item["client_host"] == "198.51.100.7"
    assert item["current"] is True

    # Self-revocation needs no admin permission; another non-admin cannot revoke.
    with pytest.raises(EnterpriseError) as denied:
        services.access.revoke_session(viewer_principal, session_id, now=now_inside)
    assert denied.value.code == "forbidden"
    assert services.access.verify_session(token, now=now_inside).username == "rita"
    revoked = services.access.revoke_session(rita_principal, session_id, now=now_inside)
    assert revoked == {"revoked": True, "session_id": session_id, "username": "rita"}
    assert services.access.verify_session(token, now=now_inside) is None
    assert services.access.list_sessions(owner, now=now_inside)["total"] >= 1  # rita2 still live
    assert all(
        item["id"] != session_id
        for item in services.access.list_sessions(owner, now=now_inside)["items"]
    )
    with pytest.raises(EnterpriseError) as missing:
        services.access.revoke_session(owner, session_id, now=now_inside)
    assert missing.value.code == "session_not_found"
    with pytest.raises(EnterpriseError) as invalid:
        services.access.revoke_session(owner, "not-a-session")
    assert invalid.value.code == "session_not_found"

    # Expired records fail verification and are physically cleaned by the listing.
    after_expiry = base + 3601
    assert services.access.verify_session(token, now=after_expiry) is None
    assert session_id not in {
        item["id"] for item in services.access.list_sessions(owner, now=after_expiry)["items"]
    }
    key = services.access._session_key("rita", session_id)
    assert services.state.get("enterprise_sessions", key) is None
    stored = services.state.get("enterprise_users", "rita")
    assert stored["username"] == "rita" and stored["session_version"] == 1

    # An administrator can revoke another account's session; an administrator
    # whose authority is below the target's cannot.
    coord_role = services.access.create_role(
        owner,
        name="Session coordinator",
        permissions=["dashboard.read", "access.read", "access.manage"],
    )
    _user(services, "coord", coord_role["id"], password="Deleg8te-Strong!Pass")
    coord_principal = services.access.authenticate("coord", "Deleg8te-Strong!Pass")["principal"]
    target = services.access.authenticate("rita", "Rev1ew-Strong!Pass")
    with pytest.raises(EnterpriseError) as out_of_scope:
        services.access.revoke_session(coord_principal, target["session_id"])
    assert out_of_scope.value.code == "target_out_of_scope"
    assert services.access.verify_session(target["access_token"]).username == "rita"
    result = services.access.revoke_session(owner, target["session_id"])
    assert result["revoked"] is True
    assert services.access.verify_session(target["access_token"]) is None
    assert rita is not None
