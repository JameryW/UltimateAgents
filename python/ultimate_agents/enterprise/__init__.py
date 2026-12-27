"""Enterprise governance control plane: RBAC and curated knowledge management.

The services are durable projections over the existing :class:`RuntimeState`
(PostgreSQL in clusters, SQLite locally).  They do not create another database
or replace the Rust execution policy engine / evidence-first knowledge gate.
"""

from __future__ import annotations

from typing import Any

from .access import (
    BUILTIN_ROLES,
    PERMISSIONS,
    AccessControlService,
    AuditLog,
    Principal,
    parse_session_ttl,
    parse_temporary_password_ttl,
)
from .base import (
    ConflictError,
    EnterpriseError,
    ForbiddenError,
    NotFoundError,
    UnauthorizedError,
    ValidationError,
)
from .knowledge import KnowledgeBaseService, curated_knowledge_context_items


class EnterpriseServices:
    """Process-level composition root shared by middleware and API routes."""

    def __init__(
        self,
        state: Any,
        *,
        owner_username: str = "admin",
        session_password: str,
        signing_secret: str | None = None,
        ttl_seconds: int = 12 * 60 * 60,
        password_iterations: int = 310_000,
    ) -> None:
        self.state = state
        self.audit = AuditLog(state)
        self.access = AccessControlService(
            state,
            owner_username=owner_username,
            session_password=session_password,
            signing_secret=signing_secret,
            ttl_seconds=ttl_seconds,
            password_iterations=password_iterations,
            audit=self.audit,
        )
        self.knowledge = KnowledgeBaseService(state, access=self.access, audit=self.audit)

    def owner(self) -> Principal:
        return self.access.owner_principal()


__all__ = [
    "AccessControlService",
    "AuditLog",
    "BUILTIN_ROLES",
    "ConflictError",
    "EnterpriseError",
    "EnterpriseServices",
    "ForbiddenError",
    "KnowledgeBaseService",
    "NotFoundError",
    "PERMISSIONS",
    "Principal",
    "UnauthorizedError",
    "ValidationError",
    "curated_knowledge_context_items",
    "parse_session_ttl",
    "parse_temporary_password_ttl",
]
