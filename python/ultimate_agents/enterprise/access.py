"""Persistent access control for the enterprise Dashboard control plane.

This module owns:

* a fixed permission catalog and built-in roles,
* optional custom roles,
* the local user directory with PBKDF2-SHA256 password hashes,
* short-lived HMAC signed enterprise sessions bound to a session generation,
* project-scoped knowledge grants while system permissions stay global,
* anti-escalation checks for delegated user/role administration,
* immutable audit events for every administrative mutation.

It intentionally does not duplicate the Rust ``PolicyEngine``.  That engine
remains the sole authority for agent/tool calls.  The Dashboard login gate
here decides which human operators may call which Dashboard control-plane
capabilities.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import os
import re
import secrets
import time
from dataclasses import dataclass
from functools import lru_cache
from typing import Any

from ultimate_agents.dashboard.login_auth import (
    DEFAULT_SESSION_TTL_SECONDS,
    MAX_SESSION_TTL_SECONDS,
    MIN_SESSION_TTL_SECONDS,
)

from .base import (
    AuditLog,
    ConflictError,
    ForbiddenError,
    NotFoundError,
    ValidationError,
    clean_text,
    utc_now_iso,
)

USERS_NAMESPACE = "enterprise_users"
ROLES_NAMESPACE = "enterprise_roles"
SESSIONS_NAMESPACE = "enterprise_sessions"
ENTERPRISE_TOKEN_PREFIX = "uce1"
_TOKEN_CONTEXT = b"ultimateagents.enterprise.session.v1"
_PASSWORD_CONTEXT = b"ultimateagents.enterprise.session.password.v1"
DEFAULT_PASSWORD_ITERATIONS = 310_000
MIN_PASSWORD_ITERATIONS = 1_000
MAX_PASSWORD_ITERATIONS = 2_000_000
MAX_PASSWORD_LENGTH = 256
MIN_PASSWORD_LENGTH = 12
MAX_ROLES_PER_USER = 32
MAX_PROJECTS_PER_BINDING = 100
MAX_USERS_PAGE = 100
MAX_CUSTOM_ROLES = 100
MAX_SESSIONS_PAGE = 100
MAX_SESSIONS_PER_USER = 50
SESSION_SCAN_LIMIT = 5000
MAX_USER_AGENT_LENGTH = 240
MAX_CLIENT_HOST_LENGTH = 80
DEFAULT_TEMPORARY_PASSWORD_TTL_SECONDS = 72 * 60 * 60
MIN_TEMPORARY_PASSWORD_TTL_SECONDS = 5 * 60
MAX_TEMPORARY_PASSWORD_TTL_SECONDS = 90 * 24 * 60 * 60

_USERNAME_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{2,63}$")
_PROJECT_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{1,63}$")
_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")

PERMISSIONS: tuple[dict[str, str], ...] = (
    {
        "code": "dashboard.read",
        "domain": "workspace",
        "label": "View workspace",
        "description": "View workspace health, workers, scheduler state and alerts.",
    },
    {
        "code": "tasks.read",
        "domain": "tasks",
        "label": "View tasks",
        "description": "Read tasks, logs, event history and workflow replays.",
    },
    {
        "code": "tasks.manage",
        "domain": "tasks",
        "label": "Manage tasks",
        "description": "Submit, pause, resume, cancel, flush and trigger tasks or schedules.",
    },
    {
        "code": "governance.read",
        "domain": "governance",
        "label": "View governance",
        "description": (
            "Read approvals, attention items, cases, triggers, proactive proposals, "
            "effects and explainability data."
        ),
    },
    {
        "code": "governance.manage",
        "domain": "governance",
        "label": "Decide governance actions",
        "description": (
            "Request or decide approvals, resolve attention, manage triggers and "
            "proactive controls."
        ),
    },
    {
        "code": "runtime.read",
        "domain": "runtime",
        "label": "Inspect runtime data",
        "description": (
            "Search repositories and files, inspect memory and inference operations "
            "and experiments."
        ),
    },
    {
        "code": "runtime.manage",
        "domain": "runtime",
        "label": "Modify runtime data",
        "description": (
            "Write or delete memory, reconcile inference operations and mutate runtime-owned data."
        ),
    },
    {
        "code": "realtime.read",
        "domain": "realtime",
        "label": "View realtime sessions",
        "description": "View realtime decision health, sessions and history.",
    },
    {
        "code": "realtime.use",
        "domain": "realtime",
        "label": "Use realtime decisions",
        "description": "Submit screenshots and instructions to the realtime decision service.",
    },
    {
        "code": "knowledge.read",
        "domain": "knowledge",
        "label": "Read knowledge",
        "description": (
            "Read published knowledge and, for authors, working revisions in the "
            "granted projects. Knowledge permissions alone can be project-scoped."
        ),
    },
    {
        "code": "knowledge.write",
        "domain": "knowledge",
        "label": "Author knowledge",
        "description": "Create entries, edit drafts and submit revisions for independent review.",
    },
    {
        "code": "knowledge.review",
        "domain": "knowledge",
        "label": "Review knowledge",
        "description": (
            "Approve or reject submitted revisions. Authors may never review their own revision."
        ),
    },
    {
        "code": "knowledge.publish",
        "domain": "knowledge",
        "label": "Publish knowledge",
        "description": (
            "Publish approved revisions, archive published entries, restore archived "
            "entries and retrieve published content."
        ),
    },
    {
        "code": "access.read",
        "domain": "access",
        "label": "View access configuration",
        "description": "View users, roles, effective grants and identity-related state.",
    },
    {
        "code": "access.manage",
        "domain": "access",
        "label": "Manage access",
        "description": (
            "Create and update users, reset passwords, revoke sessions, assign roles "
            "and manage custom roles."
        ),
    },
    {
        "code": "audit.read",
        "domain": "audit",
        "label": "Read audit trail",
        "description": "Read the append-only enterprise audit log.",
    },
)
PERMISSION_BY_CODE = {entry["code"]: entry for entry in PERMISSIONS}
PERMISSION_CODES = frozenset(PERMISSION_BY_CODE)
SCOPABLE_PERMISSIONS = frozenset(code for code in PERMISSION_CODES if code.startswith("knowledge."))
BASELINE_PERMISSIONS = frozenset({"dashboard.read"})
NON_SCOPABLE_PERMISSIONS = PERMISSION_CODES - SCOPABLE_PERMISSIONS - BASELINE_PERMISSIONS


def _role(
    role_id: str,
    name: str,
    description: str,
    permissions: list[str] | tuple[str, ...],
    *,
    assignable: bool = True,
) -> dict[str, Any]:
    return {
        "id": role_id,
        "name": name,
        "description": description,
        "permissions": list(permissions),
        "built_in": True,
        "assignable": assignable,
        "created_at": "",
        "updated_at": "",
    }


BUILTIN_ROLES: tuple[dict[str, Any], ...] = (
    _role(
        "owner",
        "Workspace owner",
        (
            "The environment-configured owner account. Full access, cannot be "
            "assigned to directory users."
        ),
        sorted(PERMISSION_CODES),
        assignable=False,
    ),
    _role(
        "enterprise_admin",
        "Enterprise administrator",
        (
            "Delegated administrator with every control-plane permission. Can manage "
            "all directory users and custom roles but cannot impersonate the "
            "environment owner."
        ),
        sorted(PERMISSION_CODES),
    ),
    _role(
        "knowledge_manager",
        "Knowledge manager",
        (
            "Curate, review and publish knowledge. Bind this role to specific "
            "projects to enforce space boundaries."
        ),
        [
            "dashboard.read",
            "knowledge.read",
            "knowledge.write",
            "knowledge.review",
            "knowledge.publish",
        ],
    ),
    _role(
        "knowledge_author",
        "Knowledge author",
        (
            "Draft and submit knowledge revisions. Cannot approve or publish; bind "
            "to specific projects for least privilege."
        ),
        ["dashboard.read", "knowledge.read", "knowledge.write"],
    ),
    _role(
        "operator",
        "Operations operator",
        (
            "Run and observe tasks, govern approvals and use runtime tools. No user, "
            "role or audit administration."
        ),
        [
            "dashboard.read",
            "tasks.read",
            "tasks.manage",
            "governance.read",
            "governance.manage",
            "runtime.read",
            "runtime.manage",
            "realtime.read",
            "realtime.use",
            "knowledge.read",
        ],
    ),
    _role(
        "auditor",
        "Auditor",
        "Read-only access across operations, access configuration, knowledge and the audit trail.",
        [
            "dashboard.read",
            "tasks.read",
            "governance.read",
            "runtime.read",
            "realtime.read",
            "knowledge.read",
            "access.read",
            "audit.read",
        ],
    ),
    _role(
        "viewer",
        "Viewer",
        "Read-only workspace, tasks, realtime status and published knowledge.",
        ["dashboard.read", "tasks.read", "realtime.read", "knowledge.read"],
    ),
)
BUILTIN_ROLE_MAP = {role["id"]: role for role in BUILTIN_ROLES}


@dataclass(frozen=True)
class RoleBinding:
    role_id: str
    role_name: str
    permissions: tuple[str, ...]
    projects: tuple[str, ...]


@dataclass(frozen=True)
class Principal:
    id: str
    username: str
    display_name: str
    kind: str
    bindings: tuple[RoleBinding, ...]
    permissions: frozenset[str]
    must_change_password: bool = False
    temporary_password_expires_at: int | None = None

    @property
    def is_owner(self) -> bool:
        return self.kind == "owner"


def parse_session_ttl(raw: str | None) -> int:
    if raw is None or not str(raw).strip():
        return DEFAULT_SESSION_TTL_SECONDS
    try:
        value = int(str(raw).strip())
    except ValueError:
        return DEFAULT_SESSION_TTL_SECONDS
    return max(MIN_SESSION_TTL_SECONDS, min(MAX_SESSION_TTL_SECONDS, value))


def parse_temporary_password_ttl(raw: str | None) -> int:
    """Clamp the generated-credential lifetime (5 minutes–90 days, default 72h)."""

    if raw is None or not str(raw).strip():
        return DEFAULT_TEMPORARY_PASSWORD_TTL_SECONDS
    try:
        value = int(str(raw).strip())
    except ValueError:
        return DEFAULT_TEMPORARY_PASSWORD_TTL_SECONDS
    return max(
        MIN_TEMPORARY_PASSWORD_TTL_SECONDS,
        min(MAX_TEMPORARY_PASSWORD_TTL_SECONDS, value),
    )


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(text: str) -> bytes | None:
    if not text or len(text) > 8192:
        return None
    try:
        raw = text.encode("ascii")
        padded = raw + b"=" * (-len(raw) % 4)
        return base64.b64decode(padded, altchars=b"-_", validate=True)
    except (UnicodeEncodeError, binascii.Error, ValueError):
        return None


class EnterpriseSessionSigner:
    """HMAC-SHA256 sessions for directory users (prefix ``uce1``)."""

    def __init__(
        self,
        *,
        password: str,
        signing_secret: str | None = None,
        ttl_seconds: int = DEFAULT_SESSION_TTL_SECONDS,
    ) -> None:
        if not isinstance(password, str) or not password:
            raise ValueError("an environment password is required to sign enterprise sessions")
        self.ttl_seconds = max(
            MIN_SESSION_TTL_SECONDS,
            min(MAX_SESSION_TTL_SECONDS, int(ttl_seconds or DEFAULT_SESSION_TTL_SECONDS)),
        )
        key_material = (signing_secret or password).encode("utf-8")
        password_fingerprint = hmac.new(
            key_material,
            _PASSWORD_CONTEXT + b"\0" + password.encode("utf-8"),
            hashlib.sha256,
        ).digest()
        self._signing_key = hmac.new(
            key_material,
            _TOKEN_CONTEXT + b"\0" + password_fingerprint,
            hashlib.sha256,
        ).digest()

    def issue_with_claims(
        self, subject: str, session_version: int, *, now: float | None = None
    ) -> tuple[str, int, dict[str, Any]]:
        issued_at = int(time.time() if now is None else now)
        expires_at = issued_at + self.ttl_seconds
        payload = {
            "v": 1,
            "sub": subject,
            "ver": int(session_version),
            "iat": issued_at,
            "exp": expires_at,
            "jti": secrets.token_hex(12),
        }
        encoded = _b64url_encode(
            json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        )
        signing_input = f"{ENTERPRISE_TOKEN_PREFIX}.{encoded}".encode("ascii")
        signature = hmac.new(self._signing_key, signing_input, hashlib.sha256).digest()
        token = f"{ENTERPRISE_TOKEN_PREFIX}.{encoded}.{_b64url_encode(signature)}"
        return token, expires_at, payload

    def issue(
        self, subject: str, session_version: int, *, now: float | None = None
    ) -> tuple[str, int]:
        token, expires_at, _payload = self.issue_with_claims(subject, session_version, now=now)
        return token, expires_at

    def verify(self, token: object, *, now: float | None = None) -> dict[str, Any] | None:
        if not isinstance(token, str) or len(token) > 4096:
            return None
        parts = token.split(".")
        if len(parts) != 3 or parts[0] != ENTERPRISE_TOKEN_PREFIX:
            return None
        signature = _b64url_decode(parts[2])
        if signature is None or len(signature) != hashlib.sha256().digest_size:
            return None
        signing_input = f"{ENTERPRISE_TOKEN_PREFIX}.{parts[1]}".encode("ascii", errors="ignore")
        expected = hmac.new(self._signing_key, signing_input, hashlib.sha256).digest()
        if not hmac.compare_digest(signature, expected):
            return None
        payload_bytes = _b64url_decode(parts[1])
        if payload_bytes is None:
            return None
        try:
            payload = json.loads(payload_bytes.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            return None
        if not isinstance(payload, dict) or payload.get("v") != 1:
            return None
        subject = payload.get("sub")
        version = payload.get("ver")
        issued_at = payload.get("iat")
        expires_at = payload.get("exp")
        jti = payload.get("jti")
        if (
            not isinstance(subject, str)
            or isinstance(version, bool)
            or not isinstance(version, int)
            or isinstance(issued_at, bool)
            or not isinstance(issued_at, int)
            or isinstance(expires_at, bool)
            or not isinstance(expires_at, int)
            or not isinstance(jti, str)
            or len(jti) < 16
        ):
            return None
        current = int(time.time() if now is None else now)
        if expires_at <= current or issued_at > current + 60:
            return None
        if expires_at - issued_at != self.ttl_seconds:
            return None
        return payload


def validate_password(password: object, *, username: str = "") -> str:
    if not isinstance(password, str):
        raise ValidationError("Password must be a string", code="weak_password")
    if len(password) < MIN_PASSWORD_LENGTH:
        raise ValidationError(
            f"Password must be at least {MIN_PASSWORD_LENGTH} characters",
            code="weak_password",
        )
    if len(password) > MAX_PASSWORD_LENGTH:
        raise ValidationError(
            f"Password must be at most {MAX_PASSWORD_LENGTH} characters",
            code="weak_password",
        )
    classes = sum(
        (
            any(ch.islower() for ch in password),
            any(ch.isupper() for ch in password),
            any(ch.isdigit() for ch in password),
            any(not ch.isalnum() for ch in password),
        )
    )
    if classes < 3:
        raise ValidationError(
            "Password must combine at least three of: lowercase, uppercase, digits, symbols",
            code="weak_password",
        )
    lowered = password.lower()
    if username and len(username) >= 3 and username.lower() in lowered:
        raise ValidationError("Password must not contain the username", code="weak_password")
    if password.strip() != password or password.strip() == "":
        raise ValidationError("Password must not be only whitespace", code="weak_password")
    return password


def hash_password(password: str, *, iterations: int = DEFAULT_PASSWORD_ITERATIONS) -> str:
    rounds = max(MIN_PASSWORD_ITERATIONS, min(MAX_PASSWORD_ITERATIONS, int(iterations)))
    salt = os.urandom(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, rounds, dklen=32)
    return f"pbkdf2_sha256${rounds}${_b64url_encode(salt)}${_b64url_encode(digest)}"


def verify_password(password: object, stored: object) -> bool:
    if not isinstance(password, str) or not isinstance(stored, str):
        return False
    parts = stored.split("$")
    if len(parts) != 4 or parts[0] != "pbkdf2_sha256":
        return False
    try:
        rounds = int(parts[1])
    except ValueError:
        return False
    if not MIN_PASSWORD_ITERATIONS <= rounds <= MAX_PASSWORD_ITERATIONS:
        return False
    salt = _b64url_decode(parts[2])
    expected = _b64url_decode(parts[3])
    if salt is None or expected is None or len(salt) < 8 or len(expected) != 32:
        return False
    try:
        actual = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, rounds, dklen=32)
    except (UnicodeEncodeError, ValueError):
        return False
    return hmac.compare_digest(actual, expected)


@lru_cache(maxsize=1)
def _dummy_password_hash() -> str:
    return hash_password(
        "not-a-real-account-password-placeholder", iterations=DEFAULT_PASSWORD_ITERATIONS
    )


def generate_temporary_password(username: str = "") -> str:
    lower = "abcdefghijkmnopqrstuvwxyz"
    upper = "ABCDEFGHJKLMNPQRSTUVWXYZ"
    digits = "23456789"
    symbols = "!@#$%^&*-_=+"
    every = lower + upper + digits + symbols
    chooser = secrets.SystemRandom()
    for _ in range(12):
        chars = [
            secrets.choice(lower),
            secrets.choice(upper),
            secrets.choice(digits),
            secrets.choice(symbols),
        ]
        chars.extend(secrets.choice(every) for _ in range(16))
        chooser.shuffle(chars)
        candidate = "".join(chars)
        try:
            validate_password(candidate, username=username)
            return candidate
        except ValidationError:
            continue
    raise RuntimeError("unable to generate a policy-compliant temporary password")


def _normalize_username(raw: Any) -> str:
    if not isinstance(raw, str):
        raise ValidationError(
            "username must be a string", code="invalid_username", details={"field": "username"}
        )
    username = raw.strip().lower()
    if not _USERNAME_RE.match(username):
        raise ValidationError(
            (
                "username must be 3–64 lowercase letters, digits, dots, dashes or "
                "underscores and start with a letter or digit"
            ),
            code="invalid_username",
            details={"field": "username"},
        )
    return username


def _normalize_email(value: Any) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ValidationError(
            "email must be a string", code="invalid_field", details={"field": "email"}
        )
    email = value.strip()
    if not email:
        return ""
    if len(email) > 254 or not _EMAIL_RE.match(email):
        raise ValidationError(
            "email is not a valid address", code="invalid_field", details={"field": "email"}
        )
    return email


def _normalize_projects(value: Any) -> list[str]:
    if value is None:
        return ["*"]
    if not isinstance(value, list) or len(value) == 0 or len(value) > MAX_PROJECTS_PER_BINDING:
        raise ValidationError(
            f"projects must be a non-empty list of at most {MAX_PROJECTS_PER_BINDING} project ids",
            code="invalid_scope",
            details={"field": "projects"},
        )
    projects: list[str] = []
    for item in value:
        if not isinstance(item, str):
            raise ValidationError("project ids must be strings", code="invalid_scope")
        project = item.strip().lower()
        if project == "*":
            projects.append("*")
        elif _PROJECT_RE.match(project):
            projects.append(project)
        else:
            raise ValidationError(
                "project ids must be 2–64 lowercase letters, digits, dots, dashes or underscores",
                code="invalid_scope",
                details={"field": "projects"},
            )
    unique = sorted(set(projects))
    if "*" in unique and len(unique) > 1:
        raise ValidationError("'*' cannot be combined with named projects", code="invalid_scope")
    return unique


class AccessControlService:
    """User directory, RBAC role catalog and enterprise session verification."""

    def __init__(
        self,
        state: Any,
        *,
        owner_username: str = "admin",
        session_password: str,
        signing_secret: str | None = None,
        ttl_seconds: int = DEFAULT_SESSION_TTL_SECONDS,
        password_iterations: int = DEFAULT_PASSWORD_ITERATIONS,
        temporary_password_ttl_seconds: int | None = None,
        audit: AuditLog | None = None,
    ) -> None:
        self.state = state
        self.owner_username = str(owner_username or "admin").strip() or "admin"
        self.password_iterations = max(
            MIN_PASSWORD_ITERATIONS, min(MAX_PASSWORD_ITERATIONS, int(password_iterations))
        )
        self.temporary_password_ttl_seconds = parse_temporary_password_ttl(
            os.environ.get("UC_TEMPORARY_PASSWORD_TTL_SECONDS")
            if temporary_password_ttl_seconds is None
            else str(temporary_password_ttl_seconds)
        )
        self.signer = EnterpriseSessionSigner(
            password=session_password, signing_secret=signing_secret, ttl_seconds=ttl_seconds
        )
        self.audit = audit or AuditLog(state)

    @staticmethod
    def _temporary_password_expiry(user: dict[str, Any]) -> int | None:
        raw = user.get("temporary_password_expires_at")
        if raw is None:
            return None
        try:
            return int(raw)
        except (TypeError, ValueError):
            return 0

    def _temporary_password_expired(self, user: dict[str, Any], *, now_epoch: int) -> bool:
        if not user.get("must_change_password"):
            return False
        raw = user.get("temporary_password_expires_at")
        if raw is None:
            # Accounts created before expiry tracking keep the previous
            # forced-change-only behavior until the next admin reset.
            return False
        try:
            return int(raw) <= int(now_epoch)
        except (TypeError, ValueError):
            return True

    # ── principals and effective permissions ──────────────────────────

    def owner_principal(self) -> Principal:
        role = BUILTIN_ROLE_MAP["owner"]
        binding = RoleBinding(
            role_id="owner",
            role_name=role["name"],
            permissions=tuple(sorted(PERMISSION_CODES)),
            projects=("*",),
        )
        return Principal(
            id=f"owner:{self.owner_username}",
            username=self.owner_username,
            display_name=self.owner_username,
            kind="owner",
            bindings=(binding,),
            permissions=PERMISSION_CODES,
        )

    def can(self, principal: Principal, permission: str, project_id: str | None = None) -> bool:
        if permission not in PERMISSION_CODES:
            return False
        if principal.is_owner:
            return True
        for binding in principal.bindings:
            if permission not in binding.permissions:
                continue
            if binding.projects == ("*",):
                return True
            if permission in BASELINE_PERMISSIONS:
                return True
            if (
                permission in SCOPABLE_PERMISSIONS
                and project_id is not None
                and project_id in binding.projects
            ):
                return True
        return False

    def allowed_projects(self, principal: Principal, permission: str) -> set[str] | None:
        """Return ``None`` when the permission is global, else accessible project ids."""

        if permission not in PERMISSION_CODES:
            return set()
        if principal.is_owner:
            return None
        projects: set[str] = set()
        for binding in principal.bindings:
            if permission not in binding.permissions:
                continue
            if binding.projects == ("*",):
                return None
            if permission in BASELINE_PERMISSIONS:
                return None
            if permission in SCOPABLE_PERMISSIONS:
                projects.update(binding.projects)
        return projects

    def has_permission(self, principal: Principal, permission: str) -> bool:
        if principal.is_owner:
            return permission in PERMISSION_CODES
        return permission in principal.permissions

    def serialize_principal(self, principal: Principal) -> dict[str, Any]:
        scoped: dict[str, list[str]] = {}
        for permission in sorted(principal.permissions):
            if self.can(principal, permission):
                continue
            projects = sorted(
                {
                    project
                    for binding in principal.bindings
                    if permission in binding.permissions
                    for project in binding.projects
                    if project != "*"
                }
            )
            if projects:
                scoped[permission] = projects
        return {
            "id": principal.id,
            "username": principal.username,
            "display_name": principal.display_name,
            "kind": principal.kind,
            "roles": [
                {
                    "role_id": binding.role_id,
                    "role_name": binding.role_name,
                    "projects": list(binding.projects),
                    "permissions": list(binding.permissions),
                }
                for binding in principal.bindings
            ],
            "permissions": sorted(principal.permissions),
            "global_permissions": sorted(
                permission
                for permission in principal.permissions
                if self.can(principal, permission)
            ),
            "scoped_permissions": scoped,
            "must_change_password": bool(principal.must_change_password),
            "temporary_password_expires_at": principal.temporary_password_expires_at,
        }

    def record_denied(
        self,
        actor: Principal,
        permission: str,
        *,
        action: str,
        resource_type: str = "",
        resource_id: str = "",
        project_id: str | None = None,
        extra: dict[str, Any] | None = None,
    ) -> None:
        details = {"required_permission": permission, "reason": "missing_permission"}
        if extra:
            details.update(extra)
        self.audit.safe_append(
            actor=actor.id,
            action=action,
            outcome="denied",
            resource_type=resource_type,
            resource_id=resource_id,
            project_id=project_id or "",
            details=details,
        )

    def require(
        self,
        actor: Principal,
        permission: str,
        project_id: str | None = None,
        *,
        action: str,
        resource_type: str = "",
        resource_id: str = "",
    ) -> None:
        if self.can(actor, permission, project_id):
            return
        details: dict[str, Any] = {"required_permission": permission}
        if project_id is not None:
            details["project_id"] = project_id
        self.record_denied(
            actor,
            permission,
            action=action,
            resource_type=resource_type,
            resource_id=resource_id,
            project_id=project_id,
        )
        raise ForbiddenError(details=details)

    # ── role catalog ──────────────────────────────────────────────────

    def _custom_roles(self) -> dict[str, dict[str, Any]]:
        roles: dict[str, dict[str, Any]] = {}
        for raw in self.state.records(ROLES_NAMESPACE):
            if not isinstance(raw, dict):
                continue
            role = dict(raw)
            role.pop("key", None)
            role_id = str(role.get("id") or "")
            perms = [p for p in role.get("permissions", []) if p in PERMISSION_CODES]
            if not role_id or len(perms) == 0:
                continue
            roles[role_id] = {
                "id": role_id,
                "name": str(role.get("name") or role_id),
                "description": str(role.get("description") or ""),
                "permissions": perms,
                "built_in": False,
                "assignable": True,
                "created_at": str(role.get("created_at") or ""),
                "updated_at": str(role.get("updated_at") or ""),
                "created_by": str(role.get("created_by") or ""),
                "updated_by": str(role.get("updated_by") or ""),
            }
        return roles

    def get_role(self, role_id: str) -> dict[str, Any] | None:
        builtin = BUILTIN_ROLE_MAP.get(role_id)
        if builtin is not None:
            return dict(builtin)
        return self._custom_roles().get(role_id)

    def _all_roles(self) -> list[dict[str, Any]]:
        roles = [dict(role) for role in BUILTIN_ROLES]
        roles.extend(self._custom_roles().values())
        return roles

    def _role_permissions(self, role_id: str) -> list[str] | None:
        role = self.get_role(role_id)
        return list(role["permissions"]) if role is not None else None

    def _actor_covers_binding(
        self, actor: Principal, permission: str, projects: tuple[str, ...]
    ) -> bool:
        if actor.is_owner:
            return True
        if permission in BASELINE_PERMISSIONS:
            return self.can(actor, permission)
        if projects == ("*",):
            return self.can(actor, permission)
        if permission in SCOPABLE_PERMISSIONS:
            return all(self.can(actor, permission, project) for project in projects)
        return False

    def _assert_actor_can_grant(
        self, actor: Principal, role: dict[str, Any], projects: list[str]
    ) -> None:
        if role["id"] == "owner" or not role.get("assignable", True):
            raise ForbiddenError(
                "The workspace owner role is reserved for the environment account",
                code="reserved_role",
                details={"role_id": role["id"]},
            )
        scope = tuple(projects)
        for permission in role["permissions"]:
            if not self._actor_covers_binding(actor, permission, scope):
                raise ForbiddenError(
                    "Cannot grant permissions or scopes exceeding your own authority",
                    code="privilege_escalation",
                    details={"permission": permission, "role_id": role["id"]},
                )

    def _principal_covers(self, actor: Principal, target: Principal) -> bool:
        if actor.is_owner:
            return True
        for binding in target.bindings:
            for permission in binding.permissions:
                if not self._actor_covers_binding(actor, permission, binding.projects):
                    return False
        return True

    def _assert_actor_covers_target(self, actor: Principal, target: Principal) -> None:
        if self._principal_covers(actor, target):
            return
        raise ForbiddenError(
            (
                "The target account holds authority beyond your own; a "
                "higher-privileged administrator must manage it"
            ),
            code="target_out_of_scope",
            details={"target": target.username},
        )

    # ── users and sessions ────────────────────────────────────────────

    def _get_user(self, username: str) -> dict[str, Any] | None:
        raw = self.state.get(USERS_NAMESPACE, username)
        if not isinstance(raw, dict):
            return None
        if raw.get("username") != username:
            return None
        return raw

    def _principal_from_user(self, user: dict[str, Any]) -> Principal:
        username = str(user.get("username") or "")
        bindings: list[RoleBinding] = []
        for raw in user.get("bindings") or []:
            if not isinstance(raw, dict):
                continue
            role_id = str(raw.get("role_id") or "")
            if role_id == "owner":
                continue
            role = self.get_role(role_id)
            if role is None or not role.get("assignable", True):
                continue
            try:
                projects = _normalize_projects(raw.get("projects"))
            except ValidationError:
                continue
            bindings.append(
                RoleBinding(
                    role_id=role_id,
                    role_name=str(role["name"]),
                    permissions=tuple(role["permissions"]),
                    projects=tuple(projects),
                )
            )
        permissions = frozenset(p for binding in bindings for p in binding.permissions)
        return Principal(
            id=username,
            username=username,
            display_name=str(user.get("display_name") or username),
            kind="user",
            bindings=tuple(bindings),
            permissions=permissions,
            must_change_password=bool(user.get("must_change_password")),
            temporary_password_expires_at=self._temporary_password_expiry(user),
        )

    def _serialize_user(self, user: dict[str, Any]) -> dict[str, Any]:
        principal = self._principal_from_user(user)
        return {
            "username": principal.username,
            "display_name": principal.display_name,
            "email": str(user.get("email") or ""),
            "active": bool(user.get("active", False)),
            "roles": [
                {
                    "role_id": binding.role_id,
                    "role_name": binding.role_name,
                    "projects": list(binding.projects),
                }
                for binding in principal.bindings
            ],
            "permissions": sorted(principal.permissions),
            "created_at": str(user.get("created_at") or ""),
            "created_by": str(user.get("created_by") or ""),
            "updated_at": str(user.get("updated_at") or ""),
            "updated_by": str(user.get("updated_by") or ""),
            "last_login_at": user.get("last_login_at"),
            "session_version": int(user.get("session_version") or 1),
            "must_change_password": bool(user.get("must_change_password")),
            "temporary_password_expires_at": self._temporary_password_expiry(user),
        }

    def _normalize_bindings(self, actor: Principal, raw_bindings: Any) -> list[dict[str, Any]]:
        if raw_bindings is None:
            return []
        if not isinstance(raw_bindings, list) or len(raw_bindings) > MAX_ROLES_PER_USER:
            raise ValidationError(
                f"bindings must be a list of at most {MAX_ROLES_PER_USER} role assignments",
                code="invalid_bindings",
                details={"field": "bindings"},
            )
        normalized: list[dict[str, Any]] = []
        seen: set[str] = set()
        for item in raw_bindings:
            if not isinstance(item, dict):
                raise ValidationError("each binding must be an object", code="invalid_bindings")
            role_id = item.get("role_id")
            if not isinstance(role_id, str) or not role_id.strip():
                raise ValidationError("binding.role_id is required", code="invalid_bindings")
            role_id = role_id.strip()
            if role_id in seen:
                raise ValidationError("a role may only be assigned once", code="invalid_bindings")
            seen.add(role_id)
            role = self.get_role(role_id)
            if role is None:
                raise ValidationError(
                    f"unknown role: {role_id}", code="unknown_role", details={"role_id": role_id}
                )
            projects = _normalize_projects(item.get("projects"))
            if projects != ["*"] and any(
                p in NON_SCOPABLE_PERMISSIONS for p in role["permissions"]
            ):
                raise ValidationError(
                    "this role contains system-level permissions and must be bound globally ('*')",
                    code="role_requires_global_scope",
                    details={"role_id": role_id},
                )
            self._assert_actor_can_grant(actor, role, projects)
            normalized.append({"role_id": role_id, "projects": projects})
        return sorted(normalized, key=lambda item: item["role_id"])

    def list_users(
        self,
        actor: Principal,
        *,
        limit: int = 50,
        cursor: str = "",
        query: str = "",
        status: str = "",
    ) -> dict[str, Any]:
        self.require(actor, "access.read", action="access.users.list")
        if type(limit) is not int or not 1 <= limit <= MAX_USERS_PAGE:
            raise ValidationError(
                f"limit must be between 1 and {MAX_USERS_PAGE}", code="invalid_limit"
            )
        if len(cursor) > 256:
            raise ValidationError("cursor is too long", code="invalid_cursor")
        if len(query) > 128:
            raise ValidationError("query is too long", code="invalid_query")
        status = status.strip().lower()
        if status not in ("", "active", "disabled"):
            raise ValidationError("status must be active or disabled", code="invalid_filter")
        needle = query.strip().lower()
        matches: list[dict[str, Any]] = []
        after = cursor
        while len(matches) <= limit:
            rows = self.state.query(USERS_NAMESPACE, after=after, limit=100)
            if not rows:
                break
            for row in rows:
                record = {k: v for k, v in row.items() if k != "key"}
                username = str(record.get("username") or "")
                if not username or record.get("active") is None:
                    continue
                active = bool(record.get("active"))
                if status == "active" and not active:
                    continue
                if status == "disabled" and active:
                    continue
                haystack = " ".join(
                    [
                        username,
                        str(record.get("display_name") or ""),
                        str(record.get("email") or ""),
                    ]
                ).lower()
                if needle and needle not in haystack:
                    continue
                matches.append(self._serialize_user(record))
                if len(matches) > limit:
                    break
            after = str(rows[-1].get("key", after))
            if len(rows) < 100:
                break
        next_cursor = matches[limit - 1]["username"] if len(matches) > limit else None
        return {
            "items": matches[:limit],
            "next_cursor": next_cursor,
            "limit": limit,
        }

    def get_user(self, actor: Principal, username: str) -> dict[str, Any]:
        self.require(
            actor,
            "access.read",
            action="access.user.read",
            resource_type="user",
            resource_id=str(username),
        )
        normalized = _normalize_username(username)
        user = self._get_user(normalized)
        if user is None:
            raise NotFoundError("User not found", code="user_not_found")
        return self._serialize_user(user)

    def create_user(
        self,
        actor: Principal,
        *,
        username: Any,
        display_name: Any = "",
        email: Any = "",
        password: Any = None,
        bindings: Any = None,
        now: float | None = None,
    ) -> dict[str, Any]:
        self.require(actor, "access.manage", action="access.user.create", resource_type="user")
        normalized = _normalize_username(username)
        if normalized in {self.owner_username.lower(), "owner", "system"}:
            raise ValidationError(
                "username is reserved", code="reserved_username", details={"field": "username"}
            )
        display = clean_text(display_name, field="display_name", max_len=120) or normalized
        address = _normalize_email(email)
        normalized_bindings = self._normalize_bindings(actor, bindings)
        temporary: str | None = None
        if password is None or password == "":
            temporary = generate_temporary_password(normalized)
            password_value = temporary
        else:
            password_value = validate_password(password, username=normalized)
        password_hash = hash_password(password_value, iterations=self.password_iterations)
        now_ts = time.time() if now is None else float(now)
        created_at = utc_now_iso(now_ts)
        record = {
            "username": normalized,
            "display_name": display,
            "email": address,
            "password_hash": password_hash,
            "active": True,
            "bindings": normalized_bindings,
            "session_version": 1,
            "must_change_password": temporary is not None,
            "temporary_password_expires_at": (
                int(now_ts) + self.temporary_password_ttl_seconds if temporary is not None else None
            ),
            "created_at": created_at,
            "created_by": actor.id,
            "updated_at": created_at,
            "updated_by": actor.id,
            "last_login_at": None,
        }

        def create(current: dict[str, Any]) -> dict[str, Any]:
            if current:
                raise ConflictError("A user with this username already exists", code="user_exists")
            return record

        with self.state.transaction() as tx:
            created = tx.mutate(USERS_NAMESPACE, normalized, create)
            self.audit.append_in(
                tx,
                actor=actor.id,
                action="access.user.created",
                resource_type="user",
                resource_id=normalized,
                details={
                    "roles": normalized_bindings,
                    "temporary_password_issued": temporary is not None,
                },
            )
        result = self._serialize_user(created)
        if temporary is not None:
            result["temporary_password"] = temporary
        return result

    def update_user(
        self,
        actor: Principal,
        username: Any,
        *,
        display_name: Any = None,
        email: Any = None,
        active: Any = None,
        bindings: Any = None,
    ) -> dict[str, Any]:
        normalized = _normalize_username(username)
        self.require(
            actor,
            "access.manage",
            action="access.user.update",
            resource_type="user",
            resource_id=normalized,
        )
        existing = self._get_user(normalized)
        if existing is None:
            raise NotFoundError("User not found", code="user_not_found")
        target_principal = self._principal_from_user(existing)
        self._assert_actor_covers_target(actor, target_principal)
        if not actor.is_owner and actor.username == normalized:
            if active is False:
                raise ForbiddenError(
                    "You cannot deactivate your own account",
                    code="self_lockout",
                )
            if bindings is not None:
                raise ForbiddenError(
                    "You cannot change your own role assignments",
                    code="self_escalation",
                )
        if display_name is not None:
            display = clean_text(display_name, field="display_name", max_len=120)
            if not display:
                raise ValidationError(
                    "display_name must not be empty",
                    code="invalid_field",
                    details={"field": "display_name"},
                )
        if email is not None:
            address = _normalize_email(email)
        if active is not None and not isinstance(active, bool):
            raise ValidationError(
                "active must be a boolean", code="invalid_field", details={"field": "active"}
            )
        normalized_bindings = (
            self._normalize_bindings(actor, bindings) if bindings is not None else None
        )
        now = utc_now_iso()
        changed_fields: list[str] = []

        def change(current: dict[str, Any]) -> dict[str, Any]:
            if not current or current.get("username") != normalized:
                raise NotFoundError("User not found", code="user_not_found")
            # Authority may have been promoted after the preflight snapshot.
            # Re-check the locked current row so a delegated administrator
            # cannot deactivate or downgrade a newly elevated target.
            self._assert_actor_covers_target(actor, self._principal_from_user(current))
            updated = dict(current)
            if display_name is not None and display is not current.get("display_name"):
                updated["display_name"] = display
                changed_fields.append("display_name")
            if email is not None and address != current.get("email"):
                updated["email"] = address
                changed_fields.append("email")
            if active is not None and bool(current.get("active")) != active:
                updated["active"] = active
                updated["session_version"] = int(current.get("session_version") or 1) + 1
                changed_fields.append("active")
            if normalized_bindings is not None and normalized_bindings != current.get(
                "bindings", []
            ):
                updated["bindings"] = normalized_bindings
                changed_fields.append("roles")
            if changed_fields:
                updated["updated_at"] = now
                updated["updated_by"] = actor.id
            return updated

        with self.state.transaction() as tx:
            updated = tx.mutate(USERS_NAMESPACE, normalized, change)
            if "active" in changed_fields:
                self._delete_user_sessions(normalized, tx=tx)
            if changed_fields:
                self.audit.append_in(
                    tx,
                    actor=actor.id,
                    action="access.user.updated",
                    resource_type="user",
                    resource_id=normalized,
                    details={
                        "changed": sorted(set(changed_fields)),
                        "active": bool(updated.get("active")),
                        "roles": updated.get("bindings", []),
                    },
                )
        return self._serialize_user(updated)

    def reset_password(
        self,
        actor: Principal,
        username: Any,
        *,
        password: Any = None,
        now: float | None = None,
    ) -> dict[str, Any]:
        normalized = _normalize_username(username)
        self.require(
            actor,
            "access.manage",
            action="access.user.password_reset",
            resource_type="user",
            resource_id=normalized,
        )
        existing = self._get_user(normalized)
        if existing is None:
            raise NotFoundError("User not found", code="user_not_found")
        target_principal = self._principal_from_user(existing)
        self._assert_actor_covers_target(actor, target_principal)
        if not actor.is_owner and actor.username == normalized:
            raise ForbiddenError(
                "Use the self-service password change to rotate your own credential",
                code="self_service_required",
            )
        temporary: str | None = None
        if password is None or password == "":
            temporary = generate_temporary_password(normalized)
            value = temporary
        else:
            value = validate_password(password, username=normalized)
        encoded = hash_password(value, iterations=self.password_iterations)
        now_ts = time.time() if now is None else float(now)

        def change(current: dict[str, Any]) -> dict[str, Any]:
            if not current:
                raise NotFoundError("User not found", code="user_not_found")
            self._assert_actor_covers_target(actor, self._principal_from_user(current))
            updated = dict(current)
            updated["password_hash"] = encoded
            updated["session_version"] = int(current.get("session_version") or 1) + 1
            updated["must_change_password"] = temporary is not None
            updated["temporary_password_expires_at"] = (
                int(now_ts) + self.temporary_password_ttl_seconds if temporary is not None else None
            )
            updated["updated_at"] = utc_now_iso(now_ts)
            updated["updated_by"] = actor.id
            return updated

        with self.state.transaction() as tx:
            updated = tx.mutate(USERS_NAMESPACE, normalized, change)
            self._delete_user_sessions(normalized, tx=tx)
            self.audit.append_in(
                tx,
                actor=actor.id,
                action="access.user.password_reset",
                resource_type="user",
                resource_id=normalized,
                details={
                    "temporary_password_issued": temporary is not None,
                    "sessions_revoked": True,
                },
            )
        result = self._serialize_user(updated)
        if temporary is not None:
            result["temporary_password"] = temporary
        return result

    def revoke_user_sessions(self, actor: Principal, username: Any) -> dict[str, Any]:
        normalized = _normalize_username(username)
        if not (actor.is_owner or actor.username == normalized):
            self.require(
                actor,
                "access.manage",
                action="access.user.sessions_revoked",
                resource_type="user",
                resource_id=normalized,
            )
        existing = self._get_user(normalized)
        if existing is None:
            raise NotFoundError("User not found", code="user_not_found")
        if not actor.is_owner and actor.username != normalized:
            self._assert_actor_covers_target(actor, self._principal_from_user(existing))

        def change(current: dict[str, Any]) -> dict[str, Any]:
            if not current:
                raise NotFoundError("User not found", code="user_not_found")
            if not actor.is_owner and actor.username != normalized:
                self._assert_actor_covers_target(actor, self._principal_from_user(current))
            updated = dict(current)
            updated["session_version"] = int(current.get("session_version") or 1) + 1
            updated["updated_at"] = utc_now_iso()
            updated["updated_by"] = actor.id
            return updated

        with self.state.transaction() as tx:
            updated = tx.mutate(USERS_NAMESPACE, normalized, change)
            self._delete_user_sessions(normalized, tx=tx)
            self.audit.append_in(
                tx,
                actor=actor.id,
                action="access.user.sessions_revoked",
                resource_type="user",
                resource_id=normalized,
            )
        return self._serialize_user(updated)

    def change_own_password(
        self,
        actor: Principal,
        *,
        current_password: Any,
        new_password: Any,
        user_agent: str = "",
        client_host: str = "",
    ) -> dict[str, Any]:
        if actor.is_owner:
            raise ValidationError(
                "The environment owner password is managed through deployment secrets",
                code="owner_password_managed_externally",
            )
        if not isinstance(current_password, str) or not isinstance(new_password, str):
            raise ValidationError(
                "current_password and new_password are required", code="invalid_request"
            )
        existing = self._get_user(actor.username)
        if existing is None or not existing.get("active"):
            raise NotFoundError("User not found", code="user_not_found")
        if not verify_password(current_password, existing.get("password_hash")):
            self.audit.append(
                actor=actor.id,
                action="access.user.password_changed",
                outcome="denied",
                resource_type="user",
                resource_id=actor.username,
                details={"reason": "current_password_invalid"},
            )
            raise ForbiddenError("Current password is incorrect", code="invalid_current_password")
        value = validate_password(new_password, username=actor.username)
        if verify_password(value, existing.get("password_hash")):
            raise ValidationError(
                "New password must differ from the current password", code="weak_password"
            )
        encoded = hash_password(value, iterations=self.password_iterations)
        now_ts = time.time()

        def change(current: dict[str, Any]) -> dict[str, Any]:
            if not current:
                raise NotFoundError("User not found", code="user_not_found")
            updated = dict(current)
            updated["password_hash"] = encoded
            updated["session_version"] = int(current.get("session_version") or 1) + 1
            updated["must_change_password"] = False
            updated["temporary_password_expires_at"] = None
            updated["updated_at"] = utc_now_iso(now_ts)
            updated["updated_by"] = actor.id
            return updated

        with self.state.transaction() as tx:
            updated = tx.mutate(USERS_NAMESPACE, actor.username, change)
            self._delete_user_sessions(actor.username, tx=tx)
            token, expires_at, payload = self.signer.issue_with_claims(
                actor.username, int(updated["session_version"]), now=now_ts
            )
            self._store_session(
                payload,
                user_agent=user_agent,
                client_host=client_host,
                tx=tx,
            )
            self.audit.append_in(
                tx,
                actor=actor.id,
                action="access.user.password_changed",
                resource_type="user",
                resource_id=actor.username,
                details={"sessions_revoked": True},
            )
        return {
            "user": self._serialize_user(updated),
            "access_token": token,
            "token_type": "bearer",
            "expires_in": self.signer.ttl_seconds,
            "expires_at": expires_at,
            "session_id": payload["jti"],
        }

    # ── durable session registry ───────────────────────────────────────

    @staticmethod
    def _session_key(username: str, jti: str) -> str:
        return f"{username}:{jti}"

    @staticmethod
    def _clean_session_text(value: Any, max_len: int) -> str:
        if not isinstance(value, str):
            return ""
        text = re.sub(r"[\x00-\x1f\x7f]+", " ", value).strip()
        return text[:max_len]

    def _store_session(
        self,
        payload: dict[str, Any],
        *,
        user_agent: str = "",
        client_host: str = "",
        tx: Any | None = None,
    ) -> dict[str, Any]:
        username = str(payload["sub"])
        jti = str(payload["jti"])
        record = {
            "id": jti,
            "username": username,
            "issued_at": int(payload["iat"]),
            "expires_at": int(payload["exp"]),
            "created_at": utc_now_iso(int(payload["iat"])),
            "expires_at_iso": utc_now_iso(int(payload["exp"])),
            "session_version": int(payload["ver"]),
            "user_agent": self._clean_session_text(user_agent, MAX_USER_AGENT_LENGTH),
            "client_host": self._clean_session_text(client_host, MAX_CLIENT_HOST_LENGTH),
        }
        (tx if tx is not None else self.state).mutate(
            SESSIONS_NAMESPACE,
            self._session_key(username, jti),
            lambda current: record if not current else current,
        )
        return record

    def _user_session_rows(
        self,
        username: str,
        *,
        limit: int = SESSION_SCAN_LIMIT,
        tx: Any | None = None,
    ) -> list[tuple[str, dict[str, Any]]]:
        rows: list[tuple[str, dict[str, Any]]] = []
        after = ""
        prefix = f"{username}:"
        page_limit = min(500, max(1, int(limit)))
        reader = tx if tx is not None else self.state
        while len(rows) < limit:
            page = reader.query(
                SESSIONS_NAMESPACE, prefix=prefix, after=after, limit=page_limit
            )
            if not page:
                break
            for row in page:
                key = str(row.get("key") or "")
                if key:
                    rows.append((key, {k: v for k, v in row.items() if k != "key"}))
                    if len(rows) >= limit:
                        break
            after = str(page[-1].get("key", after))
            if len(page) < page_limit:
                break
        return rows

    def _delete_user_sessions(self, username: str, *, tx: Any | None = None) -> int:
        removed = 0
        for key, _record in self._user_session_rows(username, tx=tx):
            if (tx if tx is not None else self.state).delete(SESSIONS_NAMESPACE, key):
                removed += 1
        return removed

    def _prune_user_sessions(
        self,
        username: str,
        *,
        now_epoch: int,
        current_version: int | None = None,
        tx: Any | None = None,
    ) -> None:
        target = tx if tx is not None else self.state
        for key, record in self._user_session_rows(username, tx=tx):
            try:
                expires_at = int(record.get("expires_at") or 0)
                version = int(record.get("session_version") or 0)
            except (TypeError, ValueError):
                target.delete(SESSIONS_NAMESPACE, key)
                continue
            if expires_at <= now_epoch or (
                current_version is not None and version != current_version
            ):
                target.delete(SESSIONS_NAMESPACE, key)

    def _cap_user_sessions(
        self, username: str, *, protected_jti: str, tx: Any | None = None
    ) -> int:
        """Keep at most MAX_SESSIONS_PER_USER live rows, never evicting the new login."""
        rows = self._user_session_rows(username, tx=tx)
        if len(rows) <= MAX_SESSIONS_PER_USER:
            return 0
        ordered = sorted(
            rows,
            key=lambda pair: (
                int(pair[1].get("expires_at") or 0),
                pair[0],
            ),
        )
        excess = len(rows) - MAX_SESSIONS_PER_USER
        removed = 0
        for key, record in ordered:
            if excess <= 0:
                break
            if str(record.get("id") or "") == protected_jti:
                continue
            if (tx if tx is not None else self.state).delete(SESSIONS_NAMESPACE, key):
                removed += 1
                excess -= 1
        return removed

    def _live_session_rows(
        self,
        *,
        now_epoch: int,
        username: str | None = None,
        cleanup: bool = True,
    ) -> list[tuple[str, dict[str, Any], dict[str, Any]]]:
        """Return ``(key, record, user)`` for live sessions only."""

        if username is not None:
            rows = self._user_session_rows(username)
        else:
            rows = []
            after = ""
            while True:
                page = self.state.query(SESSIONS_NAMESPACE, after=after, limit=500)
                if not page:
                    break
                for row in page:
                    key = str(row.get("key") or "")
                    if key:
                        rows.append((key, {k: v for k, v in row.items() if k != "key"}))
                after = str(page[-1].get("key", after))
                if len(page) < 500:
                    break
        live: list[tuple[str, dict[str, Any], dict[str, Any]]] = []
        user_cache: dict[str, dict[str, Any] | None] = {}
        for key, record in rows:
            try:
                expires_at = int(record.get("expires_at") or 0)
                version = int(record.get("session_version") or 0)
            except (TypeError, ValueError):
                if cleanup:
                    self.state.delete(SESSIONS_NAMESPACE, key)
                continue
            owner = str(record.get("username") or "")
            if not owner or expires_at <= now_epoch:
                if cleanup:
                    self.state.delete(SESSIONS_NAMESPACE, key)
                continue
            if owner not in user_cache:
                user_cache[owner] = self._get_user(owner)
            user = user_cache[owner]
            if (
                not isinstance(user, dict)
                or not user.get("active")
                or int(user.get("session_version") or 1) != version
            ):
                if cleanup:
                    self.state.delete(SESSIONS_NAMESPACE, key)
                continue
            live.append((key, record, user))
        return live

    def list_sessions(
        self,
        actor: Principal,
        *,
        username: str | None = None,
        limit: int = 50,
        cursor: str | None = None,
        current_token: object | None = None,
        now: float | None = None,
    ) -> dict[str, Any]:
        self.require(actor, "access.read", action="access.sessions.list")
        if type(limit) is not int or not 1 <= limit <= MAX_SESSIONS_PAGE:
            raise ValidationError(
                f"limit must be between 1 and {MAX_SESSIONS_PAGE}", code="invalid_limit"
            )
        cursor_value: tuple[int, str] | None = None
        if cursor is not None and cursor != "":
            parts = str(cursor).split(":", 1) if isinstance(cursor, str) else []
            if (
                len(parts) != 2
                or not parts[0].isdigit()
                or len(parts[0]) > 12
                or not re.fullmatch(r"[a-f0-9]{24}", parts[1])
            ):
                raise ValidationError(
                    "cursor is not valid for the session list", code="invalid_cursor"
                )
            cursor_value = (int(parts[0]), parts[1])
        now_epoch = int(time.time() if now is None else now)
        normalized: str | None = None
        if username is not None and str(username).strip():
            normalized = _normalize_username(username)
            if self._get_user(normalized) is None:
                return {"items": [], "total": 0, "limit": limit, "next_cursor": None}
        rows = self._live_session_rows(now_epoch=now_epoch, username=normalized)
        current_jti = ""
        if current_token is not None:
            claims = self.signer.verify(current_token, now=now_epoch)
            if claims is not None:
                current_jti = str(claims.get("jti") or "")
        items: list[dict[str, Any]] = []
        for _key, record, user in rows:
            session_owner = str(record.get("username") or "")
            jti = str(record.get("id") or "")
            items.append(
                {
                    "id": jti,
                    "username": session_owner,
                    "display_name": str(user.get("display_name") or session_owner),
                    "created_at": str(record.get("created_at") or ""),
                    "expires_at": int(record.get("expires_at") or 0),
                    "expires_at_iso": str(record.get("expires_at_iso") or ""),
                    "user_agent": str(record.get("user_agent") or ""),
                    "client_host": str(record.get("client_host") or ""),
                    "current": bool(current_jti and jti == current_jti),
                    "self": actor.username == session_owner,
                }
            )
        items.sort(key=lambda item: (-int(item["expires_at"]), item["id"]))
        total = len(items)
        if cursor_value is not None:
            cursor_key = (-cursor_value[0], cursor_value[1])
            items = [
                item for item in items if (-int(item["expires_at"]), str(item["id"])) > cursor_key
            ]
        page = items[:limit]
        next_cursor = (
            f"{int(page[-1]['expires_at'])}:{page[-1]['id']}"
            if len(items) > limit and page
            else None
        )
        return {"items": page, "total": total, "limit": limit, "next_cursor": next_cursor}

    def revoke_session(
        self,
        actor: Principal,
        session_id: Any,
        *,
        now: float | None = None,
    ) -> dict[str, Any]:
        if not isinstance(session_id, str) or not re.fullmatch(r"[a-f0-9]{24}", session_id):
            raise NotFoundError("Session not found", code="session_not_found")
        now_epoch = int(time.time() if now is None else now)
        target: tuple[str, dict[str, Any], dict[str, Any]] | None = None
        for key, record, user in self._live_session_rows(now_epoch=now_epoch):
            if str(record.get("id") or "") == session_id:
                target = (key, record, user)
                break
        if target is None:
            raise NotFoundError("Session not found", code="session_not_found")
        key, record, user = target
        session_owner = str(record.get("username") or "")
        if actor.username != session_owner:
            self.require(
                actor,
                "access.manage",
                action="access.session.revoke",
                resource_type="session",
                resource_id=session_id,
            )
            self._assert_actor_covers_target(actor, self._principal_from_user(user))

        def recheck_target(_session: dict[str, Any]) -> None:
            if actor.username == session_owner:
                return
            latest_user = self._get_user(session_owner)
            if latest_user is not None:
                self._assert_actor_covers_target(actor, self._principal_from_user(latest_user))

        with self.state.transaction() as tx:
            if not tx.delete(SESSIONS_NAMESPACE, key, guard=recheck_target):
                raise NotFoundError("Session not found", code="session_not_found")
            self.audit.append_in(
                tx,
                actor=actor.id,
                action="access.session.revoked",
                resource_type="session",
                resource_id=session_id,
                details={
                    "username": session_owner,
                    "self_revoked": actor.username == session_owner,
                },
            )
        return {"revoked": True, "session_id": session_id, "username": session_owner}

    def authenticate(
        self,
        username: Any,
        password: Any,
        *,
        now: float | None = None,
        user_agent: str = "",
        client_host: str = "",
        audit_login: bool = False,
    ) -> dict[str, Any] | None:
        if (
            not isinstance(username, str)
            or not isinstance(password, str)
            or not username
            or not password
        ):
            return None
        normalized = username.strip().lower()
        if not _USERNAME_RE.match(normalized) or len(password) > MAX_PASSWORD_LENGTH:
            verify_password(password, _dummy_password_hash())
            return None
        user = self._get_user(normalized)
        encoded = user.get("password_hash") if isinstance(user, dict) else None
        valid = verify_password(
            password, encoded if isinstance(encoded, str) else _dummy_password_hash()
        )
        if not isinstance(user, dict) or not valid or not user.get("active"):
            return None
        current = time.time() if now is None else float(now)
        if self._temporary_password_expired(user, now_epoch=int(current)):
            return None
        session_version = int(user.get("session_version") or 1)
        login_at = utc_now_iso(current)

        def record_login(old: dict[str, Any]) -> dict[str, Any]:
            if not old or not old.get("active"):
                return old
            updated = dict(old)
            updated["last_login_at"] = login_at
            return updated

        with self.state.transaction() as tx:
            # Session creation, pruning/eviction and the login audit row are
            # one commit. A failed audit append cannot leave a usable orphan
            # session after the HTTP client sees an error.
            self._prune_user_sessions(
                normalized,
                now_epoch=int(current),
                current_version=session_version,
                tx=tx,
            )
            token, expires_at, payload = self.signer.issue_with_claims(
                normalized, session_version, now=current
            )
            self._store_session(
                payload,
                user_agent=user_agent,
                client_host=client_host,
                tx=tx,
            )
            self._cap_user_sessions(normalized, protected_jti=str(payload["jti"]), tx=tx)
            fresh = tx.mutate(USERS_NAMESPACE, normalized, record_login)
            if audit_login:
                self.audit.append_in(
                    tx,
                    actor=normalized,
                    action="auth.login",
                    resource_type="session",
                    resource_id=normalized,
                    details={"method": "directory_password", "auth_mode": "rbac"},
                )
        return {
            "principal": self._principal_from_user(fresh or user),
            "access_token": token,
            "token_type": "bearer",
            "expires_in": self.signer.ttl_seconds,
            "expires_at": expires_at,
            "username": normalized,
            "display_name": str((fresh or user).get("display_name") or normalized),
            "session_id": payload["jti"],
            "must_change_password": bool((fresh or user).get("must_change_password")),
            "temporary_password_expires_at": self._temporary_password_expiry(fresh or user),
        }

    def verify_session(self, token: object, *, now: float | None = None) -> Principal | None:
        payload = self.signer.verify(token, now=now)
        if payload is None:
            return None
        user = self._get_user(payload["sub"])
        if user is None or not user.get("active"):
            return None
        if int(user.get("session_version") or 1) != int(payload["ver"]):
            return None
        current = time.time() if now is None else float(now)
        if self._temporary_password_expired(user, now_epoch=int(current)):
            return None
        jti = str(payload["jti"])
        session = self.state.get(SESSIONS_NAMESPACE, self._session_key(str(payload["sub"]), jti))
        if not isinstance(session, dict):
            return None
        try:
            if (
                session.get("id") != jti
                or session.get("username") != payload["sub"]
                or int(session.get("expires_at") or 0) != int(payload["exp"])
                or int(session.get("session_version") or 0) != int(payload["ver"])
            ):
                return None
        except (TypeError, ValueError):
            return None
        return self._principal_from_user(user)

    def logout_session(self, token: object, *, now: float | None = None) -> int:
        """Revoke only the individual registered session behind ``token``."""

        payload = self.signer.verify(token, now=now)
        if payload is None:
            return 0
        username = str(payload["sub"])
        user = self._get_user(username)
        if user is None or not user.get("active"):
            return 0
        if int(user.get("session_version") or 1) != int(payload["ver"]):
            return 0
        jti = str(payload["jti"])
        key = self._session_key(username, jti)
        with self.state.transaction() as tx:
            if not tx.delete(SESSIONS_NAMESPACE, key):
                return 0
            self.audit.append_in(
                tx,
                actor=username,
                action="auth.logout",
                resource_type="session",
                resource_id=jti,
                details={"method": "directory_session", "scope": "single_session"},
            )
        return 1

    # ── role administration ───────────────────────────────────────────

    def list_roles(self, actor: Principal) -> dict[str, Any]:
        self.require(actor, "access.read", action="access.roles.list")
        counts: dict[str, int] = {}
        for raw in self.state.records(USERS_NAMESPACE):
            if not isinstance(raw, dict):
                continue
            for binding in raw.get("bindings") or []:
                if isinstance(binding, dict):
                    role_id = str(binding.get("role_id") or "")
                    counts[role_id] = counts.get(role_id, 0) + 1
        roles: list[dict[str, Any]] = []
        for role in self._all_roles():
            item = dict(role)
            item["assigned_users"] = counts.get(str(role["id"]), 0)
            roles.append(item)
        return {
            "items": roles,
            "permissions": [dict(entry) for entry in PERMISSIONS],
        }

    def create_role(
        self,
        actor: Principal,
        *,
        name: Any,
        description: Any = "",
        permissions: Any,
    ) -> dict[str, Any]:
        self.require(actor, "access.manage", action="access.role.create", resource_type="role")
        clean_name = clean_text(name, field="name", min_len=2, max_len=80, required=True)
        clean_description = clean_text(description, field="description", max_len=400)
        perms = self._normalize_role_permissions(actor, permissions)
        existing = self._all_roles()
        if len([r for r in existing if not r.get("built_in")]) >= MAX_CUSTOM_ROLES:
            raise ConflictError("Custom role limit reached", code="role_limit_reached")
        lowered = clean_name.lower()
        if any(str(role["name"]).lower() == lowered for role in existing):
            raise ConflictError("A role with this name already exists", code="role_name_conflict")
        slug = re.sub(r"[^a-z0-9]+", "_", lowered).strip("_")[:24] or "role"
        role_id = f"custom_{slug}_{secrets.token_hex(3)}"
        now = utc_now_iso()
        record = {
            "id": role_id,
            "name": clean_name,
            "description": clean_description,
            "permissions": perms,
            "created_at": now,
            "created_by": actor.id,
            "updated_at": now,
            "updated_by": actor.id,
        }

        def create(current: dict[str, Any]) -> dict[str, Any]:
            if current:
                raise ConflictError("Role id already exists", code="role_exists")
            return record

        with self.state.transaction() as tx:
            tx.mutate(ROLES_NAMESPACE, role_id, create)
            self.audit.append_in(
                tx,
                actor=actor.id,
                action="access.role.created",
                resource_type="role",
                resource_id=role_id,
                details={"name": clean_name, "permissions": perms},
            )
        return self.get_role(role_id) or {
            **record,
            "built_in": False,
            "assignable": True,
            "assigned_users": 0,
        }

    def _normalize_role_permissions(self, actor: Principal, raw: Any) -> list[str]:
        if not isinstance(raw, list) or len(raw) == 0:
            raise ValidationError(
                "permissions must be a non-empty list", code="invalid_permissions"
            )
        requested: set[str] = set()
        for item in raw:
            if not isinstance(item, str) or item not in PERMISSION_CODES:
                raise ValidationError(f"unknown permission: {item!r}", code="unknown_permission")
            requested.add(item)
        for permission in sorted(requested):
            if not self.can(actor, permission):
                raise ForbiddenError(
                    "Cannot grant a permission you do not hold",
                    code="privilege_escalation",
                    details={"permission": permission},
                )
        return sorted(requested)

    def update_role(
        self,
        actor: Principal,
        role_id: str,
        *,
        name: Any = None,
        description: Any = None,
        permissions: Any = None,
    ) -> dict[str, Any]:
        self.require(
            actor,
            "access.manage",
            action="access.role.update",
            resource_type="role",
            resource_id=role_id,
        )
        builtin = BUILTIN_ROLE_MAP.get(role_id)
        if builtin is not None:
            raise ForbiddenError("Built-in roles are immutable", code="role_immutable")
        existing = self._custom_roles().get(role_id)
        if existing is None:
            raise NotFoundError("Role not found", code="role_not_found")
        # A delegated administrator cannot edit a role that already carries
        # authority beyond their own, even if the requested change removes it.
        for permission in existing["permissions"]:
            if not self.can(actor, permission):
                raise ForbiddenError(
                    "The role carries permissions beyond your authority",
                    code="target_out_of_scope",
                )
        new_name = (
            clean_text(name, field="name", min_len=2, max_len=80, required=True)
            if name is not None
            else existing["name"]
        )
        new_description = (
            clean_text(description, field="description", max_len=400)
            if description is not None
            else existing["description"]
        )
        new_permissions = (
            self._normalize_role_permissions(actor, permissions)
            if permissions is not None
            else list(existing["permissions"])
        )
        if new_name.lower() != existing["name"].lower():
            for role in self._all_roles():
                if role["id"] != role_id and str(role["name"]).lower() == new_name.lower():
                    raise ConflictError(
                        "A role with this name already exists", code="role_name_conflict"
                    )
        now = utc_now_iso()

        def change(current: dict[str, Any]) -> dict[str, Any]:
            if not current:
                raise NotFoundError("Role not found", code="role_not_found")
            updated = dict(current)
            updated.update(
                {
                    "name": new_name,
                    "description": new_description,
                    "permissions": new_permissions,
                    "updated_at": now,
                    "updated_by": actor.id,
                }
            )
            return updated

        with self.state.transaction() as tx:
            tx.mutate(ROLES_NAMESPACE, role_id, change)
            self.audit.append_in(
                tx,
                actor=actor.id,
                action="access.role.updated",
                resource_type="role",
                resource_id=role_id,
                details={
                    "name": new_name,
                    "permissions": new_permissions,
                    "permissions_changed": new_permissions != existing["permissions"],
                },
            )
        return self.get_role(role_id) or {}

    def delete_role(self, actor: Principal, role_id: str) -> dict[str, Any]:
        self.require(
            actor,
            "access.manage",
            action="access.role.delete",
            resource_type="role",
            resource_id=role_id,
        )
        if role_id in BUILTIN_ROLE_MAP:
            raise ForbiddenError("Built-in roles are immutable", code="role_immutable")
        existing = self._custom_roles().get(role_id)
        if existing is None:
            raise NotFoundError("Role not found", code="role_not_found")
        for permission in existing["permissions"]:
            if not self.can(actor, permission):
                raise ForbiddenError(
                    "The role carries permissions beyond your authority",
                    code="target_out_of_scope",
                )

        def ensure_unassigned(_role: dict[str, Any]) -> None:
            for raw in self.state.records(USERS_NAMESPACE):
                if not isinstance(raw, dict):
                    continue
                if any(
                    isinstance(binding, dict) and binding.get("role_id") == role_id
                    for binding in raw.get("bindings") or []
                ):
                    raise ConflictError(
                        "Role is still assigned to a user; reassign those users first",
                        code="role_in_use",
                        details={"role_id": role_id},
                    )

        with self.state.transaction() as tx:
            if not tx.delete(ROLES_NAMESPACE, role_id, guard=ensure_unassigned):
                raise NotFoundError("Role not found", code="role_not_found")
            self.audit.append_in(
                tx,
                actor=actor.id,
                action="access.role.deleted",
                resource_type="role",
                resource_id=role_id,
                details={"name": existing["name"]},
            )
        return {"deleted": True, "role_id": role_id}

    def overview(self, actor: Principal) -> dict[str, Any]:
        self.require(actor, "access.read", action="access.overview")
        users = [
            raw
            for raw in self.state.records(USERS_NAMESPACE)
            if isinstance(raw, dict) and raw.get("username")
        ]
        custom_roles = self._custom_roles()
        return {
            "users": {
                "total": len(users),
                "active": sum(1 for user in users if user.get("active")),
                "disabled": sum(1 for user in users if not user.get("active")),
            },
            "roles": {
                "total": len(BUILTIN_ROLES) + len(custom_roles),
                "built_in": len(BUILTIN_ROLES),
                "custom": len(custom_roles),
            },
            "permissions": len(PERMISSIONS),
            "session_ttl_seconds": self.signer.ttl_seconds,
            "sessions": {"active": len(self._live_session_rows(now_epoch=int(time.time())))},
        }


__all__ = [
    "AccessControlService",
    "AuditLog",
    "BASELINE_PERMISSIONS",
    "BUILTIN_ROLES",
    "BUILTIN_ROLE_MAP",
    "DEFAULT_PASSWORD_ITERATIONS",
    "DEFAULT_TEMPORARY_PASSWORD_TTL_SECONDS",
    "ENTERPRISE_TOKEN_PREFIX",
    "EnterpriseSessionSigner",
    "MAX_SESSIONS_PER_USER",
    "MAX_TEMPORARY_PASSWORD_TTL_SECONDS",
    "MIN_TEMPORARY_PASSWORD_TTL_SECONDS",
    "PERMISSIONS",
    "PERMISSION_BY_CODE",
    "PERMISSION_CODES",
    "Principal",
    "ROLES_NAMESPACE",
    "SESSIONS_NAMESPACE",
    "RoleBinding",
    "SCOPABLE_PERMISSIONS",
    "USERS_NAMESPACE",
    "generate_temporary_password",
    "hash_password",
    "parse_session_ttl",
    "parse_temporary_password_ttl",
    "validate_password",
    "verify_password",
]
