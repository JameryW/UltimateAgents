"""Enterprise access-control service: users, RBAC, sessions and audit."""

from __future__ import annotations

import time

import pytest
from ultimate_agents.enterprise import EnterpriseError, EnterpriseServices
from ultimate_agents.enterprise.access import (
    BUILTIN_ROLE_MAP,
    DEFAULT_TEMPORARY_PASSWORD_TTL_SECONDS,
    ENTERPRISE_TOKEN_PREFIX,
    MAX_SESSIONS_PER_USER,
    MAX_TEMPORARY_PASSWORD_TTL_SECONDS,
    MIN_TEMPORARY_PASSWORD_TTL_SECONDS,
    PERMISSION_CODES,
    PERMISSIONS,
    generate_temporary_password,
    parse_session_ttl,
    parse_temporary_password_ttl,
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
    assert created["must_change_password"] is False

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
    temporary_login = services.access.authenticate("temp-user", password)
    assert temporary_login is not None
    assert temporary_login["must_change_password"] is True
    assert temporary_login["principal"].must_change_password is True
    assert (
        services.access.serialize_principal(temporary_login["principal"])["must_change_password"]
        is True
    )
    rotated = services.access.change_own_password(
        temporary_login["principal"],
        current_password=password,
        new_password="Fresh-Credential!2026",
        user_agent="Firefox on Linux",
        client_host="198.51.100.44",
    )
    assert rotated["user"]["must_change_password"] is False
    settled = services.access.verify_session(rotated["access_token"])
    assert settled is not None and settled.must_change_password is False
    assert services.access.authenticate("temp-user", password) is None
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
    assert reset["must_change_password"] is True
    assert services.access.verify_session(token_three) is None
    assert services.access.authenticate("rita", password) is None
    new_principal, token_four = _login(services, "rita", temporary)
    assert new_principal.must_change_password is True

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
    assert rotated["user"]["must_change_password"] is False
    assert services.access.verify_session(token_four) is None
    rotated_principal = services.access.verify_session(rotated["access_token"])
    assert rotated_principal.username == "rita"
    assert rotated_principal.must_change_password is False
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


def test_temporary_password_ttl_parser_and_clamping():
    assert DEFAULT_TEMPORARY_PASSWORD_TTL_SECONDS == 72 * 60 * 60
    assert parse_temporary_password_ttl(None) == 72 * 60 * 60
    assert parse_temporary_password_ttl("broken") == 72 * 60 * 60
    assert parse_temporary_password_ttl("1") == MIN_TEMPORARY_PASSWORD_TTL_SECONDS
    assert parse_temporary_password_ttl("900") == 900
    assert parse_temporary_password_ttl("999999999") == MAX_TEMPORARY_PASSWORD_TTL_SECONDS


def test_generated_temporary_password_deadline_expiry_reset_and_rotation(services):
    owner = _owner(services)
    base = float(int(time.time()))
    services.access.temporary_password_ttl_seconds = 600
    created = services.access.create_user(
        owner,
        username="expireme",
        bindings=[{"role_id": "viewer", "projects": ["*"]}],
        now=base,
    )
    temporary = created["temporary_password"]
    deadline = int(base) + 600
    assert created["must_change_password"] is True
    assert created["temporary_password_expires_at"] == deadline
    stored = services.state.get("enterprise_users", "expireme")
    assert stored["temporary_password_expires_at"] == deadline

    # Within the deadline the generated credential opens a forced-change session.
    first = services.access.authenticate("expireme", temporary, now=base + 60)
    assert first is not None
    assert first["must_change_password"] is True
    assert first["temporary_password_expires_at"] == deadline
    assert first["principal"].temporary_password_expires_at == deadline
    assert (
        services.access.serialize_principal(first["principal"])["temporary_password_expires_at"]
        == deadline
    )
    token = first["access_token"]
    assert services.access.verify_session(token, now=base + 599).username == "expireme"

    # At the deadline both fresh login and an already-issued forced session die.
    assert services.access.verify_session(token, now=base + 600) is None
    assert services.access.authenticate("expireme", temporary, now=base + 600) is None
    assert services.access.authenticate("expireme", temporary, now=base + 601) is None

    # An administrator reset issues a new deadline and invalidates old sessions.
    reset = services.access.reset_password(owner, "expireme", password=None, now=base + 700)
    renewed = reset["temporary_password"]
    renewed_deadline = int(base + 700) + 600
    assert reset["must_change_password"] is True
    assert reset["temporary_password_expires_at"] == renewed_deadline
    assert renewed != temporary
    assert services.access.verify_session(token, now=base + 701) is None
    assert services.access.authenticate("expireme", temporary, now=base + 701) is None
    second = services.access.authenticate("expireme", renewed, now=base + 701)
    assert second is not None and second["must_change_password"] is True
    assert second["temporary_password_expires_at"] == renewed_deadline

    # Self rotation clears both the forced flag and the temporary deadline.
    rotated = services.access.change_own_password(
        second["principal"],
        current_password=renewed,
        new_password="Fresh-Credential!2026",
    )
    assert rotated["user"]["must_change_password"] is False
    assert rotated["user"]["temporary_password_expires_at"] is None
    settled = services.access.verify_session(rotated["access_token"], now=base + 703)
    assert settled is not None
    assert settled.must_change_password is False
    assert settled.temporary_password_expires_at is None

    # An explicitly chosen admin reset is not temporary and has no deadline.
    explicit = services.access.reset_password(
        owner, "expireme", password="Explicit-Admin!Pass9", now=base + 800
    )
    assert explicit["must_change_password"] is False
    assert explicit["temporary_password_expires_at"] is None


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


def test_session_registry_caps_active_sessions_per_user_and_keeps_newest(services):
    _user(services, "rita", "viewer", password="Rev1ew-Strong!Pass")
    _user(services, "other", "viewer", password="Guest-Viewer!Pass99")
    owner = _owner(services)
    base = float(int(time.time()))
    logins = [
        services.access.authenticate("rita", "Rev1ew-Strong!Pass", now=base + index)
        for index in range(MAX_SESSIONS_PER_USER + 5)
    ]
    assert all(login is not None for login in logins)
    tokens = [login["access_token"] for login in logins if login is not None]
    ids = [login["session_id"] for login in logins if login is not None]

    # The five oldest device sessions were evicted; the new login is protected.
    assert all(services.access.verify_session(token, now=base + 60) is None for token in tokens[:5])
    assert all(
        services.access.verify_session(token, now=base + 60).username == "rita"
        for token in tokens[5:]
    )
    rows = services.access._user_session_rows("rita")
    assert len(rows) == MAX_SESSIONS_PER_USER
    assert {record["id"] for _key, record in rows} == set(ids[-MAX_SESSIONS_PER_USER:])
    listing = services.access.list_sessions(
        owner, username="rita", limit=100, now=base + 60, current_token=tokens[-1]
    )
    assert listing["total"] == MAX_SESSIONS_PER_USER
    assert len(listing["items"]) == MAX_SESSIONS_PER_USER
    assert next(item for item in listing["items"] if item["current"])["id"] == ids[-1]

    # One user's cap does not affect another user's live session.
    other = services.access.authenticate("other", "Guest-Viewer!Pass99", now=base + 61)
    assert other is not None
    assert services.access.verify_session(other["access_token"], now=base + 62).username == "other"
    assert services.access.list_sessions(owner, username="other", now=base + 62)["total"] == 1

    # Logout frees a slot and the next login does not evict any survivor.
    assert services.access.logout_session(tokens[-1], now=base + 63) == 1
    assert len(services.access._user_session_rows("rita")) == MAX_SESSIONS_PER_USER - 1
    replacement = services.access.authenticate("rita", "Rev1ew-Strong!Pass", now=base + 64)
    assert replacement is not None
    assert len(services.access._user_session_rows("rita")) == MAX_SESSIONS_PER_USER
    assert services.access.verify_session(tokens[5], now=base + 65).username == "rita"


def test_delegated_admin_cannot_take_over_target_promoted_during_mutation(services, monkeypatch):
    owner = _owner(services)
    coord_role = services.access.create_role(
        owner,
        name="Scoped coordinator",
        permissions=[
            "dashboard.read",
            "access.read",
            "access.manage",
            "knowledge.read",
            "knowledge.write",
        ],
    )
    _user(services, "coord", coord_role["id"], password="Leaders-Only!Pass9")
    _user(services, "bob", "knowledge_author", password="In1tial-Bearer-Pass!9")
    high_role = services.access.create_role(
        owner, name="High authority", permissions=["tasks.read", "tasks.manage"]
    )
    coord = services.access.authenticate("coord", "Leaders-Only!Pass9")["principal"]
    original_transaction = services.state.transaction
    pending_promotions: list[str] = []

    def promote_before_target_write():
        if pending_promotions:
            key = pending_promotions.pop(0)
            services.access.update_user(
                owner, key, bindings=[{"role_id": high_role["id"], "projects": ["*"]}]
            )
        return original_transaction()

    monkeypatch.setattr(services.state, "transaction", promote_before_target_write)
    pending_promotions.append("bob")
    with pytest.raises(EnterpriseError) as reset_blocked:
        services.access.reset_password(coord, "bob", password="Takeover-High!Pass9")
    assert reset_blocked.value.code == "target_out_of_scope"
    assert services.access.authenticate("bob", "In1tial-Bearer-Pass!9") is not None
    assert services.access.authenticate("bob", "Takeover-High!Pass9") is None

    _user(services, "carol", "knowledge_author", password="In1tial-Draft-Pass!9")
    pending_promotions.append("carol")
    with pytest.raises(EnterpriseError) as disable_blocked:
        services.access.update_user(coord, "carol", active=False)
    assert disable_blocked.value.code == "target_out_of_scope"
    assert services.access._get_user("carol")["active"] is True

    with pytest.raises(EnterpriseError) as revoke_blocked:
        services.access.revoke_user_sessions(coord, "carol")
    assert revoke_blocked.value.code == "target_out_of_scope"
    assert services.access.authenticate("carol", "In1tial-Draft-Pass!9") is not None


def test_delegated_admin_cannot_revoke_session_of_concurrently_promoted_target(
    services, monkeypatch
):
    owner = _owner(services)
    coord_role = services.access.create_role(
        owner,
        name="Session coordinator",
        permissions=[
            "dashboard.read",
            "access.read",
            "access.manage",
            "knowledge.read",
            "knowledge.write",
        ],
    )
    _user(services, "coord", coord_role["id"], password="Leaders-Only!Pass9")
    _user(services, "bob", "knowledge_author", password="In1tial-Bearer-Pass!9")
    high_role = services.access.create_role(
        owner, name="High authority", permissions=["tasks.read", "tasks.manage"]
    )
    coord = services.access.authenticate("coord", "Leaders-Only!Pass9")["principal"]
    bob_session = services.access.authenticate("bob", "In1tial-Bearer-Pass!9")
    original_transaction = services.state.transaction
    promoted = False

    def promote_before_session_delete():
        nonlocal promoted
        if not promoted:
            promoted = True
            services.access.update_user(
                owner, "bob", bindings=[{"role_id": high_role["id"], "projects": ["*"]}]
            )
        return original_transaction()

    monkeypatch.setattr(services.state, "transaction", promote_before_session_delete)
    with pytest.raises(EnterpriseError) as blocked:
        services.access.revoke_session(coord, bob_session["session_id"])
    assert promoted is True
    assert blocked.value.code == "target_out_of_scope"
    assert services.access.verify_session(bob_session["access_token"]) is not None


def test_delegated_admin_cannot_delete_role_beyond_own_authority(services):
    owner = _owner(services)
    coord_role = services.access.create_role(
        owner,
        name="Limited admin",
        permissions=["dashboard.read", "access.read", "access.manage"],
    )
    _user(services, "coord", coord_role["id"], password="Leaders-Only!Pass9")
    high_role = services.access.create_role(
        owner, name="High authority", permissions=["tasks.read", "tasks.manage"]
    )
    coord = services.access.authenticate("coord", "Leaders-Only!Pass9")["principal"]
    with pytest.raises(EnterpriseError) as edit_blocked:
        services.access.update_role(coord, high_role["id"], description="Nope")
    assert edit_blocked.value.code == "target_out_of_scope"
    with pytest.raises(EnterpriseError) as delete_blocked:
        services.access.delete_role(coord, high_role["id"])
    assert delete_blocked.value.code == "target_out_of_scope"
    assert services.access.get_role(high_role["id"]) is not None


def test_session_listing_paginates_without_losing_or_repeating_devices(services):
    _user(services, "rita", "viewer", password="Rev1ew-Strong!Pass")
    _user(services, "other", "viewer", password="Guest-Viewer!Pass99")
    owner = _owner(services)
    base = float(int(time.time()))
    for index in range(3):
        assert (
            services.access.authenticate("rita", "Rev1ew-Strong!Pass", now=base + index) is not None
        )
    assert services.access.authenticate("other", "Guest-Viewer!Pass99", now=base + 10) is not None
    first = services.access.list_sessions(owner, limit=2, now=base + 20)
    assert first["total"] == 4 and len(first["items"]) == 2 and first["next_cursor"]
    second = services.access.list_sessions(
        owner, limit=2, cursor=first["next_cursor"], now=base + 20
    )
    assert second["total"] == 4 and len(second["items"]) == 2 and second["next_cursor"] is None
    assert {item["id"] for item in first["items"]}.isdisjoint(
        {item["id"] for item in second["items"]}
    )
    assert [item["expires_at"] for item in first["items"]] == sorted(
        [item["expires_at"] for item in first["items"]], reverse=True
    )
    rita = services.access.list_sessions(owner, username="rita", limit=2, now=base + 20)
    assert rita["total"] == 3 and len(rita["items"]) == 2 and rita["next_cursor"]
    for bad_cursor in ("garbage", "123:nothex", ":abc", "1:" + "A" * 24):
        with pytest.raises(EnterpriseError) as invalid:
            services.access.list_sessions(owner, cursor=bad_cursor, now=base + 20)
        assert invalid.value.code == "invalid_cursor"


def test_access_mutations_and_audit_commit_or_rollback_together(services, monkeypatch):
    owner = _owner(services)
    original_append = services.audit.append

    def fail_action(action: str):
        def failing(*args, **kwargs):
            if kwargs.get("tx") is not None and kwargs.get("action") == action:
                raise RuntimeError("simulated audit storage failure")
            return original_append(*args, **kwargs)

        return failing

    monkeypatch.setattr(services.audit, "append", fail_action("access.user.created"))
    with pytest.raises(RuntimeError):
        services.access.create_user(
            owner,
            username="ghost",
            display_name="Ghost",
            bindings=[{"role_id": "viewer", "projects": ["*"]}],
        )
    assert services.access._get_user("ghost") is None

    monkeypatch.setattr(services.audit, "append", original_append)
    _, password = _user(services, "rita", "viewer", password="Rev1ew-Strong!Pass")
    original_login = services.access.authenticate("rita", password)
    assert original_login is not None
    original_session_count = len(services.access._user_session_rows("rita"))

    monkeypatch.setattr(services.audit, "append", fail_action("access.user.password_reset"))
    with pytest.raises(RuntimeError):
        services.access.reset_password(owner, "rita", password="Different-Strong!Pass9")
    # Password, generation, existing devices and audit all rolled back together.
    assert services.access.authenticate("rita", password) is not None
    assert services.access.authenticate("rita", "Different-Strong!Pass9") is None
    assert services.access.verify_session(original_login["access_token"]) is not None
    # The successful authentication above added one session; the failed reset
    # must not have deleted the pre-existing one or changed its generation.
    assert len(services.access._user_session_rows("rita")) == original_session_count + 1
    services.access.revoke_user_sessions(owner, "rita")
    relogin = services.access.authenticate("rita", password)
    assert relogin is not None
    count_before_failed_login = len(services.access._user_session_rows("rita"))

    monkeypatch.setattr(services.audit, "append", fail_action("auth.login"))
    with pytest.raises(RuntimeError):
        services.access.authenticate("rita", password, audit_login=True)
    assert len(services.access._user_session_rows("rita")) == count_before_failed_login

    monkeypatch.setattr(services.audit, "append", original_append)
    fresh = services.access.authenticate("rita", password, audit_login=True)
    assert fresh is not None
    assert services.access.verify_session(fresh["access_token"]) is not None
    events = services.audit.list(action="auth.login", limit=10)
    assert any(event["action"] == "auth.login" for event in events["items"])
