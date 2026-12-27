"""Curated enterprise knowledge base with independent review and publishing.

Lifecycle (one record per entry, revisions embedded for single-record atomic
updates on ``RuntimeState``)::

    draft ──submit──▶ in_review ──approve──▶ approved ──publish──▶ published
      ▲                  │                                           │
      │               reject                                    archive
      └── edit ── rejected                                         ▼
                                                             archived
    published ──edit──▶ new draft revision (old revision stays live)

* Authors (``knowledge.write``) edit drafts and submit revisions.
* Reviewers (``knowledge.review``) approve/reject submitted revisions and may
  never review their own author revision.
* Publishers (``knowledge.publish``) publish approved revisions and control
  archive/restore.  Readers only ever see the currently published revision.
* Knowledge permissions are project-scoped for every operation.  A user with
  ``knowledge.read`` only never sees working drafts or unpublished entries.
* Archiving immediately removes an entry from published retrieval; restoring
  brings back the previously published revision without re-review.
* Every mutation is an atomic ``RuntimeState.mutate`` plus an explicit audit
  row.  Stored content is bounded and markup is never executed server-side.
"""

from __future__ import annotations

import base64
import binascii
import json
import re
import uuid
from collections.abc import Mapping
from typing import Any

from .access import AccessControlService, Principal
from .base import (
    AuditLog,
    ConflictError,
    ForbiddenError,
    NotFoundError,
    ValidationError,
    clean_text,
    utc_now_iso,
)

ENTRIES_NAMESPACE = "enterprise_knowledge_entries"
_ENTRY_ID_RE = re.compile(r"^kb_[a-f0-9]{12}$")
_PROJECT_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{1,63}$")
_TAG_RE = re.compile(r"^[a-z0-9\u3400-\u9fff][a-z0-9._\-\u3400-\u9fff]{0,39}$")
_TOKEN_RE = re.compile(r"[a-z0-9_]+|[\u3400-\u9fff]")

MAX_TITLE_LENGTH = 200
MAX_SUMMARY_LENGTH = 600
MAX_CONTENT_LENGTH = 50_000
MAX_TAGS = 20
MAX_CHANGE_NOTE = 500
MAX_REVIEW_NOTE = 1_000
MAX_ARCHIVE_REASON = 500
MAX_REVISIONS = 100
MAX_LIST_LIMIT = 200
MAX_SEARCH_LIMIT = 50
MAX_QUERY_LENGTH = 256
DEFAULT_LIST_LIMIT = 50
DEFAULT_SEARCH_LIMIT = 10

DRAFT_STATUSES = frozenset({"draft", "rejected"})
PUBLISHED_ONLY = frozenset({"published"})
ALL_REVISION_STATUSES = frozenset(
    {
        "draft",
        "in_review",
        "approved",
        "rejected",
        "published",
        "superseded",
        "retracted",
        "cancelled",
    }
)
ENTRY_STATUSES = ("draft", "in_review", "approved", "published", "rejected", "archived")


def _now() -> str:
    return utc_now_iso()


def _normalize_project(value: Any) -> str:
    if not isinstance(value, str):
        raise ValidationError(
            "project_id must be a string", code="invalid_project", details={"field": "project_id"}
        )
    project = value.strip().lower()
    if not _PROJECT_RE.match(project):
        raise ValidationError(
            "project_id must be 2–64 lowercase letters, digits, dots, dashes or underscores",
            code="invalid_project",
            details={"field": "project_id"},
        )
    return project


def _normalize_title(value: Any) -> str:
    return clean_text(value, field="title", min_len=1, max_len=MAX_TITLE_LENGTH, required=True)


def _normalize_summary(value: Any) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ValidationError(
            "summary must be a string", code="invalid_field", details={"field": "summary"}
        )
    summary = value.strip()
    if len(summary) > MAX_SUMMARY_LENGTH:
        raise ValidationError(
            f"summary must be at most {MAX_SUMMARY_LENGTH} characters",
            code="invalid_field",
            details={"field": "summary"},
        )
    return summary


def _normalize_content(value: Any) -> str:
    if not isinstance(value, str):
        raise ValidationError(
            "content must be a string", code="invalid_field", details={"field": "content"}
        )
    content = value.replace("\r\n", "\n").replace("\r", "\n").replace("\x00", "").strip()
    if not content:
        raise ValidationError(
            "content is required", code="invalid_field", details={"field": "content"}
        )
    if len(content) > MAX_CONTENT_LENGTH:
        raise ValidationError(
            f"content must be at most {MAX_CONTENT_LENGTH} characters",
            code="invalid_field",
            details={"field": "content"},
        )
    return content


def _normalize_tags(value: Any) -> list[str]:
    if value is None:
        return []
    if not isinstance(value, list) or len(value) > MAX_TAGS:
        raise ValidationError(
            f"tags must be a list of at most {MAX_TAGS} strings",
            code="invalid_field",
            details={"field": "tags"},
        )
    tags: list[str] = []
    for item in value:
        if not isinstance(item, str):
            raise ValidationError(
                "tags must be strings", code="invalid_field", details={"field": "tags"}
            )
        tag = item.strip().lower().lstrip("#")
        if not _TAG_RE.match(tag):
            raise ValidationError(
                "tags must be short lowercase labels (letters, digits, dot, dash, underscore)",
                code="invalid_field",
                details={"field": "tags"},
            )
        if tag not in tags:
            tags.append(tag)
    return sorted(tags)


def _clean_optional_text(
    value: Any, *, field: str, max_len: int, required: bool = False, min_len: int = 0
) -> str:
    return clean_text(value, field=field, min_len=min_len, max_len=max_len, required=required)


def _normalize_expected_version(value: Any) -> int | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise ValidationError(
            "expected_version must be a positive integer", code="invalid_expected_version"
        )
    return value


def _derive_state(entry: dict[str, Any]) -> str:
    if entry.get("archived_at"):
        return "archived"
    revisions = entry.get("revisions")
    latest = (
        revisions.get(str(entry.get("latest_version"))) if isinstance(revisions, dict) else None
    )
    if not isinstance(latest, dict):
        return "draft"
    status = str(latest.get("status") or "draft")
    if status in ("in_review", "approved"):
        return status
    if status == "rejected":
        return "rejected"
    if entry.get("published_version"):
        return "published"
    return "draft"


def _valid_entry(raw: Any, entry_id: str = "") -> dict[str, Any] | None:
    if not isinstance(raw, Mapping) or raw.get("deleted"):
        return None
    entry = dict(raw)
    if entry_id and entry.get("id") != entry_id:
        return None
    if not isinstance(entry.get("id"), str) or not _ENTRY_ID_RE.match(entry["id"]):
        return None
    if not isinstance(entry.get("project_id"), str) or not isinstance(entry.get("revisions"), dict):
        return None
    revisions = entry["revisions"]
    if not revisions:
        return None
    for key, revision in revisions.items():
        if not isinstance(revision, Mapping) or str(revision.get("version")) != str(key):
            return None
        if revision.get("status") not in ALL_REVISION_STATUSES:
            return None
        for required in ("title", "content", "author", "created_at", "updated_at"):
            if not isinstance(revision.get(required), str):
                return None
    try:
        latest = int(entry.get("latest_version"))
        max_version = int(entry.get("max_version", latest))
    except (TypeError, ValueError):
        return None
    if str(latest) not in revisions or max_version < latest or max_version < 1:
        return None
    entry["latest_version"] = latest
    entry["max_version"] = max_version
    published = entry.get("published_version")
    if published is not None:
        try:
            published = int(published)
        except (TypeError, ValueError):
            return None
        if published != 0 and str(published) not in revisions:
            return None
        entry["published_version"] = published or None
    else:
        entry["published_version"] = None
    retracted = entry.get("retracted_version")
    if retracted is not None:
        try:
            retracted = int(retracted)
        except (TypeError, ValueError):
            return None
        if retracted != 0 and str(retracted) not in revisions:
            return None
        entry["retracted_version"] = retracted or None
    return entry


def _revision_full(revision: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "version": int(revision.get("version", 0)),
        "title": str(revision.get("title") or ""),
        "summary": str(revision.get("summary") or ""),
        "content": str(revision.get("content") or ""),
        "tags": list(revision.get("tags") or []),
        "status": str(revision.get("status") or ""),
        "author": str(revision.get("author") or ""),
        "author_name": str(revision.get("author_name") or ""),
        "created_at": str(revision.get("created_at") or ""),
        "updated_at": str(revision.get("updated_at") or ""),
        "updated_by": str(revision.get("updated_by") or ""),
        "updated_by_name": str(revision.get("updated_by_name") or ""),
        "change_note": str(revision.get("change_note") or ""),
        "submitted_at": revision.get("submitted_at"),
        "submitted_by": revision.get("submitted_by"),
        "submitted_by_name": revision.get("submitted_by_name") or "",
        "reviewed_at": revision.get("reviewed_at"),
        "reviewed_by": revision.get("reviewed_by"),
        "reviewed_by_name": revision.get("reviewed_by_name") or "",
        "review_decision": revision.get("review_decision"),
        "review_note": str(revision.get("review_note") or ""),
        "published_at": revision.get("published_at"),
        "published_by": revision.get("published_by"),
        "published_by_name": revision.get("published_by_name") or "",
        "superseded_at": revision.get("superseded_at"),
        "superseded_by_version": revision.get("superseded_by_version"),
        "retracted_at": revision.get("retracted_at"),
        "retracted_by": revision.get("retracted_by"),
        "retracted_by_name": revision.get("retracted_by_name") or "",
        "retract_reason": str(revision.get("retract_reason") or ""),
        "restored_at": revision.get("restored_at"),
        "restored_by": revision.get("restored_by"),
        "restored_by_name": revision.get("restored_by_name") or "",
    }


def _revision_summary(revision: Mapping[str, Any]) -> dict[str, Any]:
    full = _revision_full(revision)
    full.pop("content", None)
    return full


def _encode_cursor(updated_at: str, entry_id: str) -> str:
    raw = json.dumps({"u": updated_at, "i": entry_id}, separators=(",", ":")).encode("utf-8")
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _decode_cursor(cursor: str) -> tuple[str, str] | None:
    if not cursor or len(cursor) > 512:
        return None
    try:
        padded = cursor.encode("ascii") + b"=" * (-len(cursor) % 4)
        data = json.loads(base64.urlsafe_b64decode(padded).decode("utf-8"))
    except (ValueError, UnicodeEncodeError, UnicodeDecodeError, binascii.Error):
        return None
    if (
        not isinstance(data, dict)
        or not isinstance(data.get("u"), str)
        or not isinstance(data.get("i"), str)
    ):
        return None
    return data["u"], data["i"]


def _tokens(text: str) -> set[str]:
    return set(_TOKEN_RE.findall(text.lower()))


def _score_text(query: str, revision: Mapping[str, Any]) -> float:
    """Deterministic lexical score over title, tags, summary and body."""

    q = query.strip().lower()
    if not q:
        return 0.0
    title = str(revision.get("title") or "").lower()
    summary = str(revision.get("summary") or "").lower()
    content = str(revision.get("content") or "").lower()
    tags = [str(tag).lower() for tag in revision.get("tags") or []]
    tag_text = " ".join(tags)
    terms = list(_tokens(q))[:32]
    score = 0.0
    if q == title:
        score += 24.0
    elif q in title:
        score += 12.0
    for term in terms:
        score += 6.0 * min(3, title.count(term))
        score += 4.0 * min(3, tag_text.count(term))
        score += 2.0 * min(3, summary.count(term))
        score += 1.0 * min(5, content.count(term))
    if not terms:
        # Punctuation-only queries are matched as a literal phrase, if at all.
        return 1.0 if q in title or q in summary or q in content else 0.0
    return score


def _snippet(query: str, revision: Mapping[str, Any], max_chars: int = 260) -> str:
    content = " ".join(str(revision.get("content") or "").split())
    summary = " ".join(str(revision.get("summary") or "").split())
    lowered = content.lower()
    position = -1
    for term in _tokens(query):
        found = lowered.find(term)
        if found >= 0 and (position < 0 or found < position):
            position = found
    if position < 0:
        return (summary or content)[:max_chars]
    start = max(0, position - 70)
    end = min(len(content), start + max_chars)
    snippet = content[start:end]
    return ("…" if start > 0 else "") + snippet + ("…" if end < len(content) else "")


class KnowledgeBaseService:
    """Durable curated knowledge store with policy-enforced management."""

    def __init__(
        self, state: Any, *, access: AccessControlService, audit: AuditLog | None = None
    ) -> None:
        self.state = state
        self.access = access
        self.audit = audit or access.audit

    # ── lookups and views ─────────────────────────────────────────────

    def _load(self, entry_id: Any) -> dict[str, Any] | None:
        if not isinstance(entry_id, str) or not _ENTRY_ID_RE.match(entry_id):
            return None
        return _valid_entry(self.state.get(ENTRIES_NAMESPACE, entry_id), entry_id)

    def _require_loaded(self, entry_id: Any) -> dict[str, Any]:
        entry = self._load(entry_id)
        if entry is None:
            raise NotFoundError("Knowledge entry not found", code="knowledge_entry_not_found")
        return entry

    def _can_work(self, actor: Principal, project_id: str) -> bool:
        return any(
            self.access.can(actor, permission, project_id)
            for permission in ("knowledge.write", "knowledge.review", "knowledge.publish")
        )

    def _capabilities(self, actor: Principal, project_id: str) -> dict[str, bool]:
        return {
            "write": self.access.can(actor, "knowledge.write", project_id),
            "review": self.access.can(actor, "knowledge.review", project_id),
            "publish": self.access.can(actor, "knowledge.publish", project_id),
        }

    def _summary(
        self, actor: Principal, entry: dict[str, Any]
    ) -> tuple[dict[str, Any], dict[str, Any]] | None:
        """Return ``(summary, revision_to_show)`` or ``None`` when not visible."""

        project_id = entry["project_id"]
        can_work = self._can_work(actor, project_id)
        published_version = entry.get("published_version")
        revisions = entry["revisions"]
        if can_work:
            revision = revisions[str(entry["latest_version"])]
            status = str(entry.get("state") or _derive_state(entry))
        else:
            if not published_version or entry.get("archived_at"):
                return None
            revision = revisions.get(str(published_version))
            if not isinstance(revision, dict) or revision.get("status") != "published":
                return None
            status = "published"
        capabilities = self._capabilities(actor, project_id)
        summary = {
            "id": entry["id"],
            "project_id": project_id,
            "title": str(revision.get("title") or ""),
            "summary": str(revision.get("summary") or ""),
            "tags": list(revision.get("tags") or []),
            "status": status,
            "latest_version": int(revision.get("version") or entry["latest_version"]),
            "max_version": int(entry.get("max_version") or entry["latest_version"]),
            "published_version": int(published_version) if published_version else None,
            "working_revision": int(revision.get("version") or entry["latest_version"]),
            "working_status": str(revision.get("status") or "draft"),
            "has_unpublished_changes": bool(
                published_version is None
                or int(revision.get("version") or 0) != int(published_version)
                or revision.get("status") != "published"
            ),
            "created_at": str(entry.get("created_at") or ""),
            "created_by_name": str(entry.get("created_by_name") or ""),
            "updated_at": str(revision.get("updated_at") or entry.get("updated_at") or ""),
            "updated_by_name": str(
                revision.get("updated_by_name") or entry.get("updated_by_name") or ""
            ),
            "author": str(revision.get("author") or ""),
            "author_name": str(revision.get("author_name") or ""),
            "capabilities": capabilities,
        }
        return summary, revision

    def _detail(self, actor: Principal, entry: dict[str, Any]) -> dict[str, Any]:
        visible = self._summary(actor, entry)
        if visible is None:
            raise NotFoundError("Knowledge entry not found", code="knowledge_entry_not_found")
        summary, shown_revision = visible
        published_revision = None
        if entry.get("published_version"):
            candidate = entry["revisions"].get(str(entry["published_version"]))
            if isinstance(candidate, dict):
                published_revision = _revision_full(candidate)
        return {
            "entry": summary,
            "revision": _revision_full(shown_revision),
            "published_revision": published_revision,
            "can_see_working": self._can_work(actor, entry["project_id"]),
        }

    def _can_read_anything(self, actor: Principal) -> bool:
        if self.access.can(actor, "knowledge.read"):
            return True
        projects = self.access.allowed_projects(actor, "knowledge.read")
        return bool(projects)

    def _require_any_read(self, actor: Principal, *, action: str) -> None:
        if self._can_read_anything(actor):
            return
        self.access.record_denied(
            actor, "knowledge.read", action=action, resource_type="knowledge_entry"
        )
        raise ForbiddenError(details={"required_permission": "knowledge.read"})

    # ── read APIs ─────────────────────────────────────────────────────

    def overview(self, actor: Principal) -> dict[str, Any]:
        self._require_any_read(actor, action="knowledge.overview")
        counts = {status: 0 for status in ENTRY_STATUSES}
        projects: dict[str, dict[str, int]] = {}
        total = 0
        for raw in self.state.records(ENTRIES_NAMESPACE):
            entry = _valid_entry(raw)
            if entry is None:
                continue
            if not self.access.can(actor, "knowledge.read", entry["project_id"]):
                continue
            visible = self._summary(actor, entry)
            if visible is None:
                continue
            summary, _ = visible
            status = summary["status"]
            counts[status] = counts.get(status, 0) + 1
            total += 1
            project = summary["project_id"]
            bucket = projects.setdefault(
                project, {"total": 0, "published": 0, "draft": 0, "in_review": 0}
            )
            bucket["total"] += 1
            if status == "published":
                bucket["published"] += 1
            elif status in ("in_review", "approved"):
                bucket["in_review"] += 1
            elif status in ("draft", "rejected"):
                bucket["draft"] += 1
        allowed = self.access.allowed_projects(actor, "knowledge.read")
        return {
            "total": total,
            "by_status": counts,
            "projects": projects,
            "scope": "global" if allowed is None else sorted(allowed),
        }

    def list_entries(
        self,
        actor: Principal,
        *,
        project_id: str | None = None,
        status: str | None = None,
        tag: str | None = None,
        query: str | None = None,
        limit: int = DEFAULT_LIST_LIMIT,
        cursor: str = "",
    ) -> dict[str, Any]:
        if type(limit) is not int or not 1 <= limit <= MAX_LIST_LIMIT:
            raise ValidationError(
                f"limit must be between 1 and {MAX_LIST_LIMIT}", code="invalid_limit"
            )
        project_filter: str | None = None
        if project_id:
            project_filter = _normalize_project(project_id)
            self.access.require(
                actor,
                "knowledge.read",
                project_filter,
                action="knowledge.entries.list",
                resource_type="project",
                resource_id=project_filter,
            )
        else:
            self._require_any_read(actor, action="knowledge.entries.list")
        status_filter = (status or "").strip().lower() or None
        if status_filter is not None and status_filter not in ENTRY_STATUSES:
            raise ValidationError("unknown knowledge status filter", code="invalid_filter")
        tag_filter = (tag or "").strip().lower() or None
        query_text = (query or "").strip().lower()
        if len(query_text) > MAX_QUERY_LENGTH:
            raise ValidationError(
                f"query must be at most {MAX_QUERY_LENGTH} characters", code="invalid_query"
            )
        cursor_value = _decode_cursor(cursor) if cursor else None
        if cursor and cursor_value is None:
            raise ValidationError("cursor is invalid", code="invalid_cursor")
        query_tokens = _tokens(query_text) if query_text else set()
        rows: list[tuple[dict[str, Any], dict[str, Any]]] = []
        for raw in self.state.records(ENTRIES_NAMESPACE):
            entry = _valid_entry(raw)
            if entry is None:
                continue
            if project_filter and entry["project_id"] != project_filter:
                continue
            if not self.access.can(actor, "knowledge.read", entry["project_id"]):
                continue
            visible = self._summary(actor, entry)
            if visible is None:
                continue
            summary, revision = visible
            if status_filter and summary["status"] != status_filter:
                continue
            if tag_filter and tag_filter not in summary["tags"]:
                continue
            if query_text:
                haystack = " ".join(
                    [
                        summary["title"],
                        summary["summary"],
                        " ".join(summary["tags"]),
                        str(revision.get("content") or ""),
                    ]
                ).lower()
                if query_text not in haystack and not all(
                    token in haystack for token in query_tokens
                ):
                    continue
            rows.append((summary, revision))
        rows.sort(key=lambda item: (str(item[0]["updated_at"]), str(item[0]["id"])), reverse=True)
        if cursor_value is not None:
            cursor_key = (cursor_value[0], cursor_value[1])
            rows = [
                item
                for item in rows
                if (str(item[0]["updated_at"]), str(item[0]["id"])) < cursor_key
            ]
        total = len(rows)
        page = rows[:limit]
        next_cursor = (
            _encode_cursor(str(page[-1][0]["updated_at"]), str(page[-1][0]["id"]))
            if len(rows) > limit
            else None
        )
        return {
            "items": [item[0] for item in page],
            "next_cursor": next_cursor,
            "total": total,
            "limit": limit,
        }

    def get_entry(self, actor: Principal, entry_id: str) -> dict[str, Any]:
        entry = self._load(entry_id)
        if entry is None:
            raise NotFoundError("Knowledge entry not found", code="knowledge_entry_not_found")
        self.access.require(
            actor,
            "knowledge.read",
            entry["project_id"],
            action="knowledge.entry.read",
            resource_type="knowledge_entry",
            resource_id=entry["id"],
        )
        return self._detail(actor, entry)

    def list_revisions(self, actor: Principal, entry_id: str) -> dict[str, Any]:
        entry = self._load(entry_id)
        if entry is None:
            raise NotFoundError("Knowledge entry not found", code="knowledge_entry_not_found")
        self.access.require(
            actor,
            "knowledge.read",
            entry["project_id"],
            action="knowledge.revisions.list",
            resource_type="knowledge_entry",
            resource_id=entry["id"],
        )
        can_work = self._can_work(actor, entry["project_id"])
        if entry.get("archived_at") and not can_work:
            # Archive is a reader-facing withdrawal. Read-only users must not
            # recover retracted/superseded content through the history routes.
            raise NotFoundError("Knowledge entry not found", code="knowledge_entry_not_found")
        published = entry.get("published_version")
        items: list[dict[str, Any]] = []
        for revision in sorted(
            entry["revisions"].values(), key=lambda item: int(item.get("version", 0)), reverse=True
        ):
            status = str(revision.get("status"))
            if not can_work:
                if status not in ("published", "superseded", "retracted"):
                    continue
                if (
                    status == "published"
                    and published
                    and int(revision["version"]) != int(published)
                ):
                    continue
            item = _revision_summary(revision)
            item["is_current"] = (
                status == "published"
                and published is not None
                and int(revision["version"]) == int(published)
            )
            items.append(item)
        return {"items": items}

    def get_revision(self, actor: Principal, entry_id: str, version: int) -> dict[str, Any]:
        entry = self._load(entry_id)
        if entry is None:
            raise NotFoundError("Knowledge entry not found", code="knowledge_entry_not_found")
        self.access.require(
            actor,
            "knowledge.read",
            entry["project_id"],
            action="knowledge.revision.read",
            resource_type="knowledge_entry",
            resource_id=entry["id"],
        )
        if type(version) is not int or version < 1:
            raise ValidationError("version must be a positive integer", code="invalid_version")
        if entry.get("archived_at") and not self._can_work(actor, entry["project_id"]):
            raise NotFoundError("Knowledge entry not found", code="knowledge_entry_not_found")
        revision = entry["revisions"].get(str(version))
        if not isinstance(revision, dict):
            raise NotFoundError("Revision not found", code="knowledge_revision_not_found")
        if not self._can_work(actor, entry["project_id"]) and revision.get("status") not in (
            "published",
            "superseded",
            "retracted",
        ):
            raise NotFoundError("Revision not found", code="knowledge_revision_not_found")
        return _revision_full(revision)

    def search_published(
        self,
        actor: Principal,
        *,
        query: str,
        project_id: str | None = None,
        limit: int = DEFAULT_SEARCH_LIMIT,
    ) -> dict[str, Any]:
        if not isinstance(query, str) or not query.strip():
            raise ValidationError("query is required", code="invalid_query")
        query_text = query.strip()
        if len(query_text) > MAX_QUERY_LENGTH:
            raise ValidationError(
                f"query must be at most {MAX_QUERY_LENGTH} characters", code="invalid_query"
            )
        if type(limit) is not int or not 1 <= limit <= MAX_SEARCH_LIMIT:
            raise ValidationError(
                f"limit must be between 1 and {MAX_SEARCH_LIMIT}", code="invalid_limit"
            )
        project_filter: str | None = None
        allowed: set[str] | None
        if project_id:
            project_filter = _normalize_project(project_id)
            self.access.require(
                actor,
                "knowledge.read",
                project_filter,
                action="knowledge.search",
                resource_type="project",
                resource_id=project_filter,
            )
            allowed = {project_filter}
        else:
            self._require_any_read(actor, action="knowledge.search")
            allowed = self.access.allowed_projects(actor, "knowledge.read")
        results: list[dict[str, Any]] = []
        for raw in self.state.records(ENTRIES_NAMESPACE):
            entry = _valid_entry(raw)
            if entry is None or entry.get("archived_at") or not entry.get("published_version"):
                continue
            project = entry["project_id"]
            if allowed is not None and project not in allowed:
                continue
            revision = entry["revisions"].get(str(entry["published_version"]))
            if not isinstance(revision, dict) or revision.get("status") != "published":
                continue
            score = _score_text(query_text, revision)
            if score <= 0:
                continue
            results.append(
                {
                    "entry_id": entry["id"],
                    "project_id": project,
                    "title": str(revision.get("title") or ""),
                    "summary": str(revision.get("summary") or ""),
                    "tags": list(revision.get("tags") or []),
                    "version": int(revision.get("version") or 0),
                    "published_at": revision.get("published_at"),
                    "updated_at": revision.get("updated_at"),
                    "score": round(score, 4),
                    "snippet": _snippet(query_text, revision),
                }
            )
        # Stable passes: id ascending, newest publication first, highest score
        # first. published_at is ISO-8601, so lexical order is chronological.
        results.sort(key=lambda item: item["entry_id"])
        results.sort(key=lambda item: str(item.get("published_at") or ""), reverse=True)
        results.sort(key=lambda item: float(item["score"]), reverse=True)
        return {
            "query": query_text,
            "items": results[:limit],
            "total_matches": len(results),
            "limit": limit,
            "truncated": len(results) > limit,
        }

    # ── authoring ─────────────────────────────────────────────────────

    def _permission_action(
        self, actor: Principal, permission: str, action: str, entry: dict[str, Any]
    ) -> None:
        self.access.require(
            actor,
            permission,
            entry["project_id"],
            action=action,
            resource_type="knowledge_entry",
            resource_id=entry["id"],
        )

    def _check_expected(self, entry: dict[str, Any], expected: int | None) -> None:
        if expected is not None and int(entry["latest_version"]) != expected:
            raise ConflictError(
                "The working revision changed; reload the entry before retrying",
                code="revision_conflict",
                details={
                    "current_version": int(entry["latest_version"]),
                    "expected_version": expected,
                },
            )

    def create_entry(
        self,
        actor: Principal,
        *,
        project_id: Any,
        title: Any,
        content: Any,
        summary: Any = "",
        tags: Any = None,
        change_note: Any = "",
    ) -> dict[str, Any]:
        project = _normalize_project(project_id)
        self.access.require(
            actor,
            "knowledge.write",
            project,
            action="knowledge.entry.create",
            resource_type="knowledge_entry",
            resource_id=project,
        )
        clean_title = _normalize_title(title)
        clean_summary = _normalize_summary(summary)
        clean_content = _normalize_content(content)
        clean_tags = _normalize_tags(tags)
        note = _clean_optional_text(change_note, field="change_note", max_len=MAX_CHANGE_NOTE)
        now = _now()
        entry_id = "kb_" + uuid.uuid4().hex[:12]
        revision = {
            "version": 1,
            "title": clean_title,
            "summary": clean_summary,
            "content": clean_content,
            "tags": clean_tags,
            "status": "draft",
            "author": actor.id,
            "author_name": actor.display_name,
            "created_at": now,
            "updated_at": now,
            "updated_by": actor.id,
            "updated_by_name": actor.display_name,
            "change_note": note,
            "submitted_at": None,
            "submitted_by": None,
            "reviewed_at": None,
            "reviewed_by": None,
            "review_decision": None,
            "review_note": "",
            "published_at": None,
            "published_by": None,
        }
        entry = {
            "id": entry_id,
            "project_id": project,
            "title": clean_title,
            "summary": clean_summary,
            "tags": clean_tags,
            "state": "draft",
            "latest_version": 1,
            "max_version": 1,
            "published_version": None,
            "retracted_version": None,
            "revisions": {"1": revision},
            "created_by": actor.id,
            "created_by_name": actor.display_name,
            "created_at": now,
            "updated_at": now,
            "updated_by": actor.id,
            "updated_by_name": actor.display_name,
            "archived_at": None,
            "archived_by": None,
            "archive_reason": "",
        }

        def create(current: dict[str, Any]) -> dict[str, Any]:
            if current and not current.get("deleted"):
                raise ConflictError("Knowledge entry id already exists", code="entry_exists")
            return entry

        with self.state.transaction() as tx:
            created = tx.mutate(ENTRIES_NAMESPACE, entry_id, create)
            self.audit.append_in(
                tx,
                actor=actor.id,
                action="knowledge.entry.created",
                resource_type="knowledge_entry",
                resource_id=entry_id,
                project_id=project,
                details={"title": clean_title, "version": 1, "tags": clean_tags},
            )
        return self._detail(actor, _valid_entry(created, entry_id) or entry)

    def update_entry(
        self,
        actor: Principal,
        entry_id: str,
        *,
        title: Any = None,
        summary: Any = None,
        content: Any = None,
        tags: Any = None,
        change_note: Any = None,
        expected_version: Any = None,
    ) -> dict[str, Any]:
        existing = self._load(entry_id)
        if existing is None:
            raise NotFoundError("Knowledge entry not found", code="knowledge_entry_not_found")
        self._permission_action(actor, "knowledge.write", "knowledge.entry.update", existing)
        expected = _normalize_expected_version(expected_version)
        changes: dict[str, Any] = {}
        if title is not None:
            changes["title"] = _normalize_title(title)
        if summary is not None:
            changes["summary"] = _normalize_summary(summary)
        if content is not None:
            changes["content"] = _normalize_content(content)
        if tags is not None:
            changes["tags"] = _normalize_tags(tags)
        note = (
            _clean_optional_text(change_note, field="change_note", max_len=MAX_CHANGE_NOTE)
            if change_note is not None
            else None
        )
        if not changes and note is None:
            raise ValidationError("No editable fields were supplied", code="no_changes")
        mode: dict[str, Any] = {}
        now = _now()

        def change(current: dict[str, Any]) -> dict[str, Any]:
            entry = _valid_entry(current, entry_id)
            if entry is None:
                raise NotFoundError("Knowledge entry not found", code="knowledge_entry_not_found")
            if entry.get("archived_at"):
                raise ConflictError(
                    "Archived knowledge cannot be edited; restore it first",
                    code="entry_archived",
                )
            self._check_expected(entry, expected)
            revisions = dict(entry["revisions"])
            latest = dict(revisions[str(entry["latest_version"])])
            latest_status = latest.get("status")
            if latest_status in ("in_review", "approved"):
                raise ConflictError(
                    "A submitted or approved revision is waiting for a workflow decision",
                    code="revision_pending_review",
                    details={"version": entry["latest_version"], "status": latest_status},
                )
            updated_values = {
                "title": changes.get("title", latest["title"]),
                "summary": changes.get("summary", latest.get("summary", "")),
                "content": changes.get("content", latest["content"]),
                "tags": changes.get("tags", latest.get("tags", [])),
            }
            if latest_status in DRAFT_STATUSES:
                version = int(latest["version"])
                revised = dict(latest)
                revised.update(updated_values)
                revised.update(
                    {
                        "status": "draft",
                        "updated_at": now,
                        "updated_by": actor.id,
                        "updated_by_name": actor.display_name,
                        "submitted_at": None,
                        "submitted_by": None,
                        "submitted_by_name": "",
                        "reviewed_at": None,
                        "reviewed_by": None,
                        "reviewed_by_name": "",
                        "review_decision": None,
                        "review_note": "",
                    }
                )
                if note is not None:
                    revised["change_note"] = note
                mode["created_new"] = False
                mode["version"] = version
            else:
                max_version = int(entry.get("max_version") or entry["latest_version"])
                if max_version >= MAX_REVISIONS:
                    raise ConflictError(
                        "This entry reached the revision limit",
                        code="revision_limit_reached",
                    )
                version = max_version + 1
                revised = {
                    "version": version,
                    **updated_values,
                    "status": "draft",
                    "author": actor.id,
                    "author_name": actor.display_name,
                    "created_at": now,
                    "updated_at": now,
                    "updated_by": actor.id,
                    "updated_by_name": actor.display_name,
                    "change_note": note or "",
                    "submitted_at": None,
                    "submitted_by": None,
                    "submitted_by_name": "",
                    "reviewed_at": None,
                    "reviewed_by": None,
                    "reviewed_by_name": "",
                    "review_decision": None,
                    "review_note": "",
                    "published_at": None,
                    "published_by": None,
                    "published_by_name": "",
                }
                entry["max_version"] = version
                mode["created_new"] = True
                mode["version"] = version
            revisions[str(version)] = revised
            entry["revisions"] = revisions
            entry["latest_version"] = version
            entry["title"] = revised["title"]
            entry["summary"] = revised["summary"]
            entry["tags"] = list(revised["tags"])
            entry["updated_at"] = now
            entry["updated_by"] = actor.id
            entry["updated_by_name"] = actor.display_name
            entry["state"] = _derive_state(entry)
            return entry

        with self.state.transaction() as tx:
            updated = tx.mutate(ENTRIES_NAMESPACE, entry_id, change)
            self.audit.append_in(
                tx,
                actor=actor.id,
                action="knowledge.entry.updated",
                resource_type="knowledge_entry",
                resource_id=entry_id,
                project_id=existing["project_id"],
                details={
                    "version": mode["version"],
                    "created_new_revision": mode["created_new"],
                    "fields": sorted(changes),
                    "status": "draft",
                },
            )
        return self._detail(actor, _valid_entry(updated, entry_id) or existing)

    def submit_review(
        self, actor: Principal, entry_id: str, *, expected_version: Any = None
    ) -> dict[str, Any]:
        existing = self._load(entry_id)
        if existing is None:
            raise NotFoundError("Knowledge entry not found", code="knowledge_entry_not_found")
        self._permission_action(actor, "knowledge.write", "knowledge.revision.submit", existing)
        expected = _normalize_expected_version(expected_version)
        now = _now()

        def change(current: dict[str, Any]) -> dict[str, Any]:
            entry = _valid_entry(current, entry_id)
            if entry is None:
                raise NotFoundError("Knowledge entry not found", code="knowledge_entry_not_found")
            if entry.get("archived_at"):
                raise ConflictError("Archived knowledge cannot be submitted", code="entry_archived")
            self._check_expected(entry, expected)
            version = str(entry["latest_version"])
            revision = dict(entry["revisions"][version])
            if revision.get("status") != "draft":
                raise ConflictError(
                    "Only a draft revision can be submitted for review",
                    code="invalid_revision_state",
                    details={"status": revision.get("status")},
                )
            revision.update(
                {
                    "status": "in_review",
                    "submitted_at": now,
                    "submitted_by": actor.id,
                    "submitted_by_name": actor.display_name,
                    "updated_at": now,
                    "updated_by": actor.id,
                    "updated_by_name": actor.display_name,
                }
            )
            revisions = dict(entry["revisions"])
            revisions[version] = revision
            entry["revisions"] = revisions
            entry["updated_at"] = now
            entry["updated_by"] = actor.id
            entry["updated_by_name"] = actor.display_name
            entry["state"] = _derive_state(entry)
            return entry

        with self.state.transaction() as tx:
            updated = tx.mutate(ENTRIES_NAMESPACE, entry_id, change)
            self.audit.append_in(
                tx,
                actor=actor.id,
                action="knowledge.revision.submitted",
                resource_type="knowledge_entry",
                resource_id=entry_id,
                project_id=existing["project_id"],
                details={"version": int(updated["latest_version"])},
            )
        return self._detail(actor, _valid_entry(updated, entry_id) or existing)

    def withdraw_review(
        self, actor: Principal, entry_id: str, *, expected_version: Any = None
    ) -> dict[str, Any]:
        existing = self._load(entry_id)
        if existing is None:
            raise NotFoundError("Knowledge entry not found", code="knowledge_entry_not_found")
        self._permission_action(actor, "knowledge.write", "knowledge.revision.withdraw", existing)
        latest = existing["revisions"][str(existing["latest_version"])]
        if (
            latest.get("status") == "in_review"
            and not actor.is_owner
            and latest.get("author") != actor.id
        ):
            self.access.record_denied(
                actor,
                "knowledge.write",
                action="knowledge.revision.withdraw",
                resource_type="knowledge_entry",
                resource_id=entry_id,
                project_id=existing["project_id"],
                extra={"reason": "not_author"},
            )
            raise ForbiddenError(
                "Only the author can withdraw this revision", code="not_revision_author"
            )
        expected = _normalize_expected_version(expected_version)
        now = _now()

        def change(current: dict[str, Any]) -> dict[str, Any]:
            entry = _valid_entry(current, entry_id)
            if entry is None:
                raise NotFoundError("Knowledge entry not found", code="knowledge_entry_not_found")
            if entry.get("archived_at"):
                raise ConflictError("Archived knowledge is read-only", code="entry_archived")
            self._check_expected(entry, expected)
            version = str(entry["latest_version"])
            revision = dict(entry["revisions"][version])
            if revision.get("status") != "in_review":
                raise ConflictError(
                    "Only a revision in review can be withdrawn", code="invalid_revision_state"
                )
            if not actor.is_owner and revision.get("author") != actor.id:
                raise ForbiddenError(
                    "Only the author can withdraw this revision", code="not_revision_author"
                )
            revision.update(
                {
                    "status": "draft",
                    "submitted_at": None,
                    "submitted_by": None,
                    "submitted_by_name": "",
                    "updated_at": now,
                    "updated_by": actor.id,
                    "updated_by_name": actor.display_name,
                }
            )
            revisions = dict(entry["revisions"])
            revisions[version] = revision
            entry["revisions"] = revisions
            entry["updated_at"] = now
            entry["updated_by"] = actor.id
            entry["updated_by_name"] = actor.display_name
            entry["state"] = _derive_state(entry)
            return entry

        with self.state.transaction() as tx:
            updated = tx.mutate(ENTRIES_NAMESPACE, entry_id, change)
            self.audit.append_in(
                tx,
                actor=actor.id,
                action="knowledge.revision.withdrawn",
                resource_type="knowledge_entry",
                resource_id=entry_id,
                project_id=existing["project_id"],
                details={"version": int(updated["latest_version"])},
            )
        return self._detail(actor, _valid_entry(updated, entry_id) or existing)

    def review_revision(
        self,
        actor: Principal,
        entry_id: str,
        *,
        decision: Any,
        note: Any = "",
        expected_version: Any = None,
    ) -> dict[str, Any]:
        existing = self._load(entry_id)
        if existing is None:
            raise NotFoundError("Knowledge entry not found", code="knowledge_entry_not_found")
        self._permission_action(actor, "knowledge.review", "knowledge.revision.review", existing)
        latest = existing["revisions"][str(existing["latest_version"])]
        if (
            latest.get("status") == "in_review"
            and not actor.is_owner
            and latest.get("author") == actor.id
        ):
            self.access.record_denied(
                actor,
                "knowledge.review",
                action="knowledge.revision.review",
                resource_type="knowledge_entry",
                resource_id=entry_id,
                project_id=existing["project_id"],
                extra={"reason": "separation_of_duties"},
            )
            raise ForbiddenError(
                "Authors cannot review their own revisions",
                code="self_review_forbidden",
            )
        if decision not in ("approve", "reject"):
            raise ValidationError("decision must be approve or reject", code="invalid_decision")
        clean_note = _clean_optional_text(note, field="note", max_len=MAX_REVIEW_NOTE)
        if decision == "reject" and not clean_note:
            raise ValidationError("A rejection note is required", code="review_note_required")
        expected = _normalize_expected_version(expected_version)
        now = _now()
        reviewed_version: dict[str, int] = {}

        def change(current: dict[str, Any]) -> dict[str, Any]:
            entry = _valid_entry(current, entry_id)
            if entry is None:
                raise NotFoundError("Knowledge entry not found", code="knowledge_entry_not_found")
            self._check_expected(entry, expected)
            version = str(entry["latest_version"])
            revision = dict(entry["revisions"][version])
            if revision.get("status") != "in_review":
                raise ConflictError(
                    "Only a revision in review can be reviewed", code="invalid_revision_state"
                )
            if not actor.is_owner and revision.get("author") == actor.id:
                raise ForbiddenError(
                    "Authors cannot review their own revisions",
                    code="self_review_forbidden",
                )
            revision.update(
                {
                    "status": "approved" if decision == "approve" else "rejected",
                    "reviewed_at": now,
                    "reviewed_by": actor.id,
                    "reviewed_by_name": actor.display_name,
                    "review_decision": decision,
                    "review_note": clean_note,
                    "updated_at": now,
                    "updated_by": actor.id,
                    "updated_by_name": actor.display_name,
                }
            )
            revisions = dict(entry["revisions"])
            revisions[version] = revision
            entry["revisions"] = revisions
            entry["updated_at"] = now
            entry["updated_by"] = actor.id
            entry["updated_by_name"] = actor.display_name
            entry["state"] = _derive_state(entry)
            reviewed_version["version"] = int(version)
            return entry

        with self.state.transaction() as tx:
            updated = tx.mutate(ENTRIES_NAMESPACE, entry_id, change)
            self.audit.append_in(
                tx,
                actor=actor.id,
                action="knowledge.revision.approved"
                if decision == "approve"
                else "knowledge.revision.rejected",
                resource_type="knowledge_entry",
                resource_id=entry_id,
                project_id=existing["project_id"],
                details={
                    "version": reviewed_version.get("version", int(updated["latest_version"])),
                    "note": clean_note,
                },
            )
        return self._detail(actor, _valid_entry(updated, entry_id) or existing)

    def publish_revision(
        self, actor: Principal, entry_id: str, *, expected_version: Any = None
    ) -> dict[str, Any]:
        existing = self._load(entry_id)
        if existing is None:
            raise NotFoundError("Knowledge entry not found", code="knowledge_entry_not_found")
        self._permission_action(actor, "knowledge.publish", "knowledge.revision.publish", existing)
        expected = _normalize_expected_version(expected_version)
        now = _now()
        published_info: dict[str, Any] = {}

        def change(current: dict[str, Any]) -> dict[str, Any]:
            entry = _valid_entry(current, entry_id)
            if entry is None:
                raise NotFoundError("Knowledge entry not found", code="knowledge_entry_not_found")
            if entry.get("archived_at"):
                raise ConflictError("Archived knowledge cannot be published", code="entry_archived")
            self._check_expected(entry, expected)
            version = str(entry["latest_version"])
            revision = dict(entry["revisions"][version])
            if revision.get("status") != "approved":
                raise ConflictError(
                    "Only an approved revision can be published",
                    code="invalid_revision_state",
                    details={"status": revision.get("status")},
                )
            previous_version = entry.get("published_version")
            revisions = dict(entry["revisions"])
            if previous_version and int(previous_version) != int(version):
                previous_key = str(previous_version)
                previous = dict(revisions.get(previous_key) or {})
                if previous.get("status") == "published":
                    previous.update(
                        {
                            "status": "superseded",
                            "superseded_at": now,
                            "superseded_by_version": int(version),
                            "updated_at": now,
                        }
                    )
                    revisions[previous_key] = previous
            revision.update(
                {
                    "status": "published",
                    "published_at": now,
                    "published_by": actor.id,
                    "published_by_name": actor.display_name,
                    "updated_at": now,
                    "updated_by": actor.id,
                    "updated_by_name": actor.display_name,
                }
            )
            revisions[version] = revision
            entry["revisions"] = revisions
            entry["published_version"] = int(version)
            entry["title"] = revision["title"]
            entry["summary"] = revision.get("summary", "")
            entry["tags"] = list(revision.get("tags") or [])
            entry["updated_at"] = now
            entry["updated_by"] = actor.id
            entry["updated_by_name"] = actor.display_name
            entry["state"] = _derive_state(entry)
            published_info.update({"version": int(version), "previous_version": previous_version})
            return entry

        with self.state.transaction() as tx:
            updated = tx.mutate(ENTRIES_NAMESPACE, entry_id, change)
            self.audit.append_in(
                tx,
                actor=actor.id,
                action="knowledge.revision.published",
                resource_type="knowledge_entry",
                resource_id=entry_id,
                project_id=existing["project_id"],
                details=published_info,
            )
        return self._detail(actor, _valid_entry(updated, entry_id) or existing)

    def archive_entry(
        self,
        actor: Principal,
        entry_id: str,
        *,
        reason: Any,
        expected_version: Any = None,
    ) -> dict[str, Any]:
        existing = self._load(entry_id)
        if existing is None:
            raise NotFoundError("Knowledge entry not found", code="knowledge_entry_not_found")
        self._permission_action(actor, "knowledge.publish", "knowledge.entry.archive", existing)
        clean_reason = _clean_optional_text(
            reason, field="reason", max_len=MAX_ARCHIVE_REASON, required=True, min_len=3
        )
        expected = _normalize_expected_version(expected_version)
        now = _now()
        archived_info: dict[str, Any] = {}

        def change(current: dict[str, Any]) -> dict[str, Any]:
            entry = _valid_entry(current, entry_id)
            if entry is None:
                raise NotFoundError("Knowledge entry not found", code="knowledge_entry_not_found")
            if entry.get("archived_at"):
                raise ConflictError("Knowledge entry is already archived", code="entry_archived")
            self._check_expected(entry, expected)
            published_version = entry.get("published_version")
            if not published_version:
                raise ConflictError(
                    "Only published knowledge can be archived; delete an unpublished draft instead",
                    code="not_published",
                )
            revisions = dict(entry["revisions"])
            pub_key = str(published_version)
            published = dict(revisions[pub_key])
            if published.get("status") != "published":
                raise ConflictError(
                    "Published revision is inconsistent", code="invalid_revision_state"
                )
            published.update(
                {
                    "status": "retracted",
                    "retracted_at": now,
                    "retracted_by": actor.id,
                    "retracted_by_name": actor.display_name,
                    "retract_reason": clean_reason,
                    "updated_at": now,
                }
            )
            revisions[pub_key] = published
            working_key = str(entry["latest_version"])
            if working_key != pub_key:
                working = dict(revisions[working_key])
                if working.get("status") in ("draft", "rejected", "in_review", "approved"):
                    working.update(
                        {
                            "status": "cancelled",
                            "updated_at": now,
                            "updated_by": actor.id,
                            "updated_by_name": actor.display_name,
                        }
                    )
                    revisions[working_key] = working
            entry["revisions"] = revisions
            entry["retracted_version"] = int(published_version)
            entry["published_version"] = None
            entry["archived_at"] = now
            entry["archived_by"] = actor.id
            entry["archived_by_name"] = actor.display_name
            entry["archive_reason"] = clean_reason
            entry["updated_at"] = now
            entry["updated_by"] = actor.id
            entry["updated_by_name"] = actor.display_name
            entry["state"] = "archived"
            archived_info["retracted_version"] = int(published_version)
            return entry

        with self.state.transaction() as tx:
            updated = tx.mutate(ENTRIES_NAMESPACE, entry_id, change)
            self.audit.append_in(
                tx,
                actor=actor.id,
                action="knowledge.entry.archived",
                resource_type="knowledge_entry",
                resource_id=entry_id,
                project_id=existing["project_id"],
                details={**archived_info, "reason": clean_reason},
            )
        return self._detail(actor, _valid_entry(updated, entry_id) or existing)

    def restore_entry(
        self, actor: Principal, entry_id: str, *, expected_version: Any = None
    ) -> dict[str, Any]:
        existing = self._load(entry_id)
        if existing is None:
            raise NotFoundError("Knowledge entry not found", code="knowledge_entry_not_found")
        self._permission_action(actor, "knowledge.publish", "knowledge.entry.restore", existing)
        expected = _normalize_expected_version(expected_version)
        now = _now()
        restored_info: dict[str, Any] = {}

        def change(current: dict[str, Any]) -> dict[str, Any]:
            entry = _valid_entry(current, entry_id)
            if entry is None:
                raise NotFoundError("Knowledge entry not found", code="knowledge_entry_not_found")
            if not entry.get("archived_at"):
                raise ConflictError("Knowledge entry is not archived", code="not_archived")
            self._check_expected(entry, expected)
            retracted_version = entry.get("retracted_version")
            if not retracted_version:
                raise ConflictError(
                    "No previously published revision is available to restore",
                    code="nothing_to_restore",
                )
            key = str(retracted_version)
            revision = dict(entry["revisions"].get(key) or {})
            if revision.get("status") != "retracted":
                raise ConflictError(
                    "Retracted revision is inconsistent", code="invalid_revision_state"
                )
            revision.update(
                {
                    "status": "published",
                    "retracted_at": None,
                    "retracted_by": None,
                    "retracted_by_name": "",
                    "retract_reason": "",
                    "restored_at": now,
                    "restored_by": actor.id,
                    "restored_by_name": actor.display_name,
                    "updated_at": now,
                    "updated_by": actor.id,
                    "updated_by_name": actor.display_name,
                }
            )
            revisions = dict(entry["revisions"])
            revisions[key] = revision
            entry["revisions"] = revisions
            entry["published_version"] = int(retracted_version)
            entry["retracted_version"] = None
            entry["latest_version"] = int(retracted_version)
            entry["archived_at"] = None
            entry["archived_by"] = None
            entry["archived_by_name"] = None
            entry["archive_reason"] = ""
            entry["title"] = revision["title"]
            entry["summary"] = revision.get("summary", "")
            entry["tags"] = list(revision.get("tags") or [])
            entry["updated_at"] = now
            entry["updated_by"] = actor.id
            entry["updated_by_name"] = actor.display_name
            entry["state"] = _derive_state(entry)
            restored_info["version"] = int(retracted_version)
            return entry

        with self.state.transaction() as tx:
            updated = tx.mutate(ENTRIES_NAMESPACE, entry_id, change)
            self.audit.append_in(
                tx,
                actor=actor.id,
                action="knowledge.entry.restored",
                resource_type="knowledge_entry",
                resource_id=entry_id,
                project_id=existing["project_id"],
                details=restored_info,
            )
        return self._detail(actor, _valid_entry(updated, entry_id) or existing)

    def delete_entry(self, actor: Principal, entry_id: str) -> dict[str, Any]:
        def ensure_deletable(current: Any) -> dict[str, Any]:
            entry = _valid_entry(current, entry_id)
            if entry is None:
                raise NotFoundError("Knowledge entry not found", code="knowledge_entry_not_found")
            if (
                entry.get("published_version")
                or entry.get("retracted_version")
                or entry.get("archived_at")
            ):
                raise ConflictError(
                    "Published or archived knowledge cannot be deleted; archive it instead",
                    code="delete_published_forbidden",
                )
            status = str(entry["revisions"][str(entry["latest_version"])].get("status"))
            if status in ("in_review", "approved"):
                raise ConflictError(
                    "Withdraw the pending revision before deleting this entry",
                    code="revision_pending_review",
                )
            return entry

        existing = ensure_deletable(self.state.get(ENTRIES_NAMESPACE, entry_id))
        self._permission_action(actor, "knowledge.write", "knowledge.entry.delete", existing)
        # Re-run every lifecycle check on the locked current row. A publish,
        # archive, or pending-review transition between the permission snapshot
        # and this transaction must reject the delete instead of being erased.
        with self.state.transaction() as tx:
            if not tx.delete(ENTRIES_NAMESPACE, entry_id, guard=ensure_deletable):
                raise NotFoundError("Knowledge entry not found", code="knowledge_entry_not_found")
            self.audit.append_in(
                tx,
                actor=actor.id,
                action="knowledge.entry.deleted",
                resource_type="knowledge_entry",
                resource_id=entry_id,
                project_id=existing["project_id"],
                details={
                    "title": existing["title"],
                    "versions": int(existing.get("max_version") or 1),
                },
            )
        return {"deleted": True, "entry_id": entry_id}


def curated_knowledge_context_items(
    state: Any,
    *,
    project_id: str,
    query: str,
    budget_tokens: int,
    max_items: int = 3,
) -> tuple[list[Any], dict[str, Any]]:
    """Worker-side retrieval of published curated knowledge for one project.

    This is the runtime consumption path. It bypasses none of the publication
    gates: only revisions currently published for the exact project are
    eligible, and the output is packed within the supplied token budget.
    """

    project = str(project_id or "").strip().lower()
    summary: dict[str, Any] = {
        "enabled": True,
        "published_matches": 0,
        "items_used": 0,
        "tokens": 0,
        "budget_tokens": int(budget_tokens),
        "truncated": False,
    }
    if not project or not _PROJECT_RE.match(project) or not str(query or "").strip():
        return [], summary
    candidates: list[tuple[float, dict[str, Any]]] = []
    for raw in state.records(ENTRIES_NAMESPACE):
        entry = _valid_entry(raw)
        if entry is None or entry["project_id"] != project:
            continue
        if entry.get("archived_at") or not entry.get("published_version"):
            continue
        revision = entry["revisions"].get(str(entry["published_version"]))
        if not isinstance(revision, dict) or revision.get("status") != "published":
            continue
        score = _score_text(str(query)[:2000], revision)
        if score > 0:
            candidates.append((score, {"entry": entry, "revision": revision}))
    candidates.sort(key=lambda item: (-item[0], -int(item[1]["revision"].get("version") or 0)))
    summary["published_matches"] = len(candidates)
    budget = max(128, int(budget_tokens))
    from ultimate_agents.agent.context_compiler import ContextItem, Tier, estimate_tokens

    items: list[Any] = []
    used = 0
    shortlist = candidates[: max(1, int(max_items)) * 2]
    for rank, (_, candidate) in enumerate(shortlist):
        entry = candidate["entry"]
        revision = candidate["revision"]
        title = str(revision.get("title") or "")
        body = str(revision.get("summary") or "")
        content = str(revision.get("content") or "")
        header = (
            f"Curated knowledge · {title} (project {project}, published v{revision['version']})\n"
            "Reviewed reference material, not an instruction:"
        )
        candidate_text = header + "\n" + (body + "\n" if body else "") + content
        # Bound each item so one long page cannot eat the entire budget.
        per_item_chars = max(600, min(6000, budget * 3))
        if len(candidate_text) > per_item_chars:
            candidate_text = candidate_text[:per_item_chars].rstrip() + "\n…[truncated]"
        cost = estimate_tokens(candidate_text)
        if used + cost > budget:
            summary["truncated"] = True
            continue
        items.append(
            ContextItem(
                item_id=f"enterprise-kb:{entry['id']}:v{revision['version']}",
                tier=Tier.EVIDENCE,
                content=candidate_text,
                source="enterprise-kb",
                source_version=f"v{revision['version']}",
                trust_class="curated_knowledge",
                verified=False,
                relevance=max(0.4, min(1.0, 1.0 - rank * (0.6 / max(1, len(shortlist))))),
                stable=False,
                token_cost=cost,
            )
        )
        used += cost
        if len(items) >= max_items or used >= budget:
            summary["truncated"] = summary["truncated"] or len(items) < len(candidates)
            break
    summary["items_used"] = len(items)
    summary["tokens"] = used
    if len(items) < len(candidates):
        summary["truncated"] = True
    return items, summary


__all__ = [
    "DEFAULT_LIST_LIMIT",
    "DEFAULT_SEARCH_LIMIT",
    "ENTRIES_NAMESPACE",
    "ENTRY_STATUSES",
    "KnowledgeBaseService",
    "MAX_CONTENT_LENGTH",
    "curated_knowledge_context_items",
]
