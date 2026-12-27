"""Curated enterprise knowledge base: lifecycle, scope, search and context."""

from __future__ import annotations

import asyncio

import pytest
from ultimate_agents.agent.types import Subtask
from ultimate_agents.agent.worker import Worker
from ultimate_agents.enterprise import EnterpriseError, EnterpriseServices
from ultimate_agents.enterprise.knowledge import curated_knowledge_context_items
from ultimate_agents.runtime_state import RuntimeState


@pytest.fixture
def services(tmp_path):
    state = RuntimeState(tmp_path / "knowledge.sqlite3", database_url="")
    return EnterpriseServices(
        state,
        owner_username="admin",
        session_password="owner-secret-pw",
        ttl_seconds=3600,
        password_iterations=1000,
    )


def _owner(services):
    return services.owner()


def _create_user(services, username: str, role: str, projects=None, password=None, actor=None):
    actor = actor or _owner(services)
    result = services.access.create_user(
        actor,
        username=username,
        display_name=username.title(),
        password=password,
        bindings=[{"role_id": role, "projects": projects or ["*"]}],
    )
    password = password or result["temporary_password"]
    login = services.access.authenticate(username, password)
    assert login is not None
    return login["principal"], login["access_token"]


def _publish(
    services,
    actor,
    project_id="atlas",
    title="Release checklist",
    summary="Safe rollout",
    content="Run smoke tests before rollout. Roll back to the previous image on failure.",
    tags=None,
):
    created = services.knowledge.create_entry(
        actor,
        project_id=project_id,
        title=title,
        summary=summary,
        content=content,
        tags=tags if tags is not None else ["release", "ops"],
        change_note="Initial version",
    )
    entry_id = created["entry"]["id"]
    services.knowledge.submit_review(actor, entry_id, expected_version=1)
    reviewed = services.knowledge.review_revision(
        actor, entry_id, decision="approve", note="owner approval", expected_version=1
    )
    assert reviewed["entry"]["status"] == "approved"
    published = services.knowledge.publish_revision(actor, entry_id, expected_version=1)
    assert published["entry"]["status"] == "published"
    return published["entry"]["id"]


def test_full_lifecycle_requires_author_reviewer_and_publisher_separation(services):
    alice, _ = _create_user(
        services, "alice", "knowledge_author", ["atlas"], password="Auth0r-Strong!Pass"
    )
    rita, _ = _create_user(
        services, "rita", "knowledge_manager", ["atlas"], password="Rev1ew-Strong!Pass"
    )
    vic, _ = _create_user(services, "vic", "viewer", password="V1ewer-Strong!Pass")

    created = services.knowledge.create_entry(
        alice,
        project_id="atlas",
        title="Atlas release checklist",
        summary="Steps for a safe production rollout",
        content="Run smoke tests before rollout. Roll back to the previous image on failure.",
        tags=["Release", "ops", "release"],
        change_note="Initial draft",
    )
    entry_id = created["entry"]["id"]
    assert entry_id.startswith("kb_") and len(entry_id) == 15
    assert created["entry"]["status"] == "draft"
    assert created["entry"]["latest_version"] == 1
    assert created["revision"]["author"] == "alice"
    assert created["revision"]["tags"] == ["ops", "release"]

    # Read-only viewers do not see a draft, and cannot fetch it by guessed id.
    assert services.knowledge.list_entries(vic)["items"] == []
    with pytest.raises(EnterpriseError) as hidden:
        services.knowledge.get_entry(vic, entry_id)
    assert hidden.value.code == "knowledge_entry_not_found"

    edited = services.knowledge.update_entry(
        alice,
        entry_id,
        content="Run smoke tests and verify the canary before rollout. Roll back on failure.",
        change_note="Clarify canary step",
        expected_version=1,
    )
    assert edited["revision"]["version"] == 1
    assert "canary" in edited["revision"]["content"]
    assert edited["entry"]["status"] == "draft"

    submitted = services.knowledge.submit_review(alice, entry_id, expected_version=1)
    assert submitted["entry"]["status"] == "in_review"
    assert submitted["revision"]["submitted_by"] == "alice"
    with pytest.raises(EnterpriseError) as locked:
        services.knowledge.update_entry(alice, entry_id, title="Changed while in review")
    assert locked.value.code == "revision_pending_review"
    with pytest.raises(EnterpriseError) as no_review_perm:
        services.knowledge.review_revision(alice, entry_id, decision="approve")
    assert no_review_perm.value.code == "forbidden"
    with pytest.raises(EnterpriseError) as early_publish:
        services.knowledge.publish_revision(rita, entry_id)
    assert early_publish.value.code == "invalid_revision_state"

    approved = services.knowledge.review_revision(
        rita, entry_id, decision="approve", note="Evidence and rollback steps look good"
    )
    assert approved["entry"]["status"] == "approved"
    assert approved["revision"]["reviewed_by"] == "rita"
    assert approved["revision"]["review_decision"] == "approve"
    assert approved["revision"]["review_note"] == "Evidence and rollback steps look good"
    assert services.knowledge.list_entries(rita, status="approved")["total"] == 1
    with pytest.raises(EnterpriseError) as no_publish_perm:
        services.knowledge.publish_revision(alice, entry_id)
    assert no_publish_perm.value.code == "forbidden"
    published = services.knowledge.publish_revision(rita, entry_id, expected_version=1)
    assert published["entry"]["status"] == "published"
    assert published["entry"]["published_version"] == 1
    assert published["entry"]["capabilities"] == {"write": True, "review": True, "publish": True}

    public = services.knowledge.get_entry(vic, entry_id)
    assert public["can_see_working"] is False
    assert public["revision"]["version"] == 1
    assert public["revision"]["status"] == "published"
    assert public["revision"]["content"].startswith("Run smoke tests")
    assert public["published_revision"]["version"] == 1
    visible = services.knowledge.list_entries(vic)
    assert visible["total"] == 1 and visible["items"][0]["title"] == "Atlas release checklist"
    assert visible["items"][0]["status"] == "published"
    assert visible["items"][0]["capabilities"] == {
        "write": False,
        "review": False,
        "publish": False,
    }


def test_author_cannot_review_own_work_even_with_review_permission(services):
    morgan, _ = _create_user(
        services, "morgan", "knowledge_manager", ["atlas"], password="Man4ger-Strong!Pass"
    )
    created = services.knowledge.create_entry(
        morgan,
        project_id="atlas",
        title="Self-review must be blocked",
        content="An author may submit and publish, but not approve their own revision.",
    )
    entry_id = created["entry"]["id"]
    services.knowledge.submit_review(morgan, entry_id)
    with pytest.raises(EnterpriseError) as self_review:
        services.knowledge.review_revision(morgan, entry_id, decision="approve")
    assert self_review.value.code == "self_review_forbidden"
    # The denied attempt is audited, and the revision stays submitted.
    detail = services.knowledge.get_entry(morgan, entry_id)
    assert detail["revision"]["status"] == "in_review"
    denied = services.audit.list(action="knowledge.revision.review", outcome="denied")["items"]
    assert denied and denied[0]["actor"] == "morgan"
    # The environment owner is the explicit break-glass reviewer.
    approved = services.knowledge.review_revision(_owner(services), entry_id, decision="approve")
    assert approved["entry"]["status"] == "approved"


def test_published_revision_stays_live_while_next_revision_cycles_and_archive_restore(services):
    owner = _owner(services)
    alice, _ = _create_user(
        services, "alice", "knowledge_author", ["atlas"], password="Auth0r-Strong!Pass"
    )
    rita, _ = _create_user(
        services, "rita", "knowledge_manager", ["atlas"], password="Rev1ew-Strong!Pass"
    )
    vic, _ = _create_user(services, "vic", "viewer", password="V1ewer-Strong!Pass")
    entry_id = _publish(services, owner)

    # Editing published knowledge opens a draft revision; v1 remains served.
    draft_v2 = services.knowledge.update_entry(
        alice,
        entry_id,
        title="Release checklist v2",
        content=(
            "Run smoke tests, a canary bake and load checks before rollout. Roll back on failure."
        ),
        change_note="Add canary bake",
        expected_version=1,
    )
    assert draft_v2["entry"]["status"] == "published"
    assert draft_v2["entry"]["working_status"] == "draft"
    assert draft_v2["entry"]["published_version"] == 1
    assert draft_v2["entry"]["working_revision"] == 2
    assert draft_v2["entry"]["has_unpublished_changes"] is True
    reader_before = services.knowledge.get_entry(vic, entry_id)
    assert reader_before["revision"]["version"] == 1
    assert reader_before["revision"]["title"] == "Release checklist"
    assert "canary bake" not in reader_before["revision"]["content"]
    assert services.knowledge.search_published(vic, query="canary bake")["total_matches"] == 0
    assert services.knowledge.search_published(vic, query="smoke tests")["items"][0]["version"] == 1
    with pytest.raises(EnterpriseError) as hidden_rev:
        services.knowledge.get_revision(vic, entry_id, 2)
    assert hidden_rev.value.code == "knowledge_revision_not_found"

    services.knowledge.submit_review(alice, entry_id, expected_version=2)
    with pytest.raises(EnterpriseError) as reject_note:
        services.knowledge.review_revision(rita, entry_id, decision="reject")
    assert reject_note.value.code == "review_note_required"
    rejected = services.knowledge.review_revision(
        rita, entry_id, decision="reject", note="Add load check evidence first"
    )
    assert rejected["entry"]["status"] == "rejected"
    assert rejected["entry"]["working_status"] == "rejected"
    assert rejected["entry"]["published_version"] == 1
    assert services.knowledge.get_entry(vic, entry_id)["revision"]["version"] == 1
    assert services.knowledge.search_published(vic, query="canary bake")["total_matches"] == 0

    # A rejected draft is edited in place, resubmitted and approved.
    reply = services.knowledge.update_entry(
        alice,
        entry_id,
        content=(
            "Run smoke tests, canary bake and load checks before rollout. Roll back on failure."
        ),
        change_note="Address review feedback",
        expected_version=2,
    )
    assert reply["revision"]["version"] == 2 and reply["entry"]["working_status"] == "draft"
    assert reply["revision"]["review_note"] == ""
    services.knowledge.submit_review(alice, entry_id, expected_version=2)
    services.knowledge.review_revision(rita, entry_id, decision="approve", note="Addressed")
    published_v2 = services.knowledge.publish_revision(rita, entry_id, expected_version=2)
    assert published_v2["entry"]["published_version"] == 2
    assert published_v2["entry"]["status"] == "published"
    assert published_v2["entry"]["working_status"] == "published"
    versions = {
        item["version"]: item for item in services.knowledge.list_revisions(vic, entry_id)["items"]
    }
    assert versions[1]["status"] == "superseded"
    assert versions[2]["status"] == "published" and versions[2]["is_current"] is True
    live = services.knowledge.search_published(vic, query="canary bake")
    assert live["total_matches"] == 1 and live["items"][0]["version"] == 2

    # A third revision is left pending when the entry is archived.
    v3 = services.knowledge.update_entry(
        alice, entry_id, summary="Pending summary", change_note="Pending v3", expected_version=2
    )
    assert v3["entry"]["working_revision"] == 3
    services.knowledge.submit_review(alice, entry_id, expected_version=3)
    with pytest.raises(EnterpriseError) as not_yet:
        services.knowledge.archive_entry(rita, entry_id, reason="no")
    assert not_yet.value.code == "invalid_field"
    archived = services.knowledge.archive_entry(
        rita, entry_id, reason="Superseded by the new runbook", expected_version=3
    )
    assert archived["entry"]["status"] == "archived"
    assert archived["entry"]["published_version"] is None
    assert services.knowledge.search_published(vic, query="canary bake")["total_matches"] == 0
    with pytest.raises(EnterpriseError) as gone_for_reader:
        services.knowledge.get_entry(vic, entry_id)
    assert gone_for_reader.value.code == "knowledge_entry_not_found"
    for hidden_version in (1, 2):
        with pytest.raises(EnterpriseError) as hidden_revision:
            services.knowledge.get_revision(vic, entry_id, hidden_version)
        assert hidden_revision.value.code == "knowledge_entry_not_found"
    with pytest.raises(EnterpriseError) as hidden_history:
        services.knowledge.list_revisions(vic, entry_id)
    assert hidden_history.value.code == "knowledge_entry_not_found"
    # Working roles keep history for restore/audit while the entry is archived.
    assert services.knowledge.get_revision(rita, entry_id, 2)["status"] == "retracted"
    history = {
        item["version"]: item
        for item in services.knowledge.list_revisions(alice, entry_id)["items"]
    }
    assert history[2]["status"] == "retracted"
    assert history[3]["status"] == "cancelled"
    with pytest.raises(EnterpriseError) as archived_edit:
        services.knowledge.update_entry(alice, entry_id, title="Cannot edit archived")
    assert archived_edit.value.code == "entry_archived"
    with pytest.raises(EnterpriseError) as archived_submit:
        services.knowledge.submit_review(alice, entry_id)
    assert archived_submit.value.code == "entry_archived"

    restored = services.knowledge.restore_entry(rita, entry_id)
    assert restored["entry"]["status"] == "published"
    assert restored["entry"]["published_version"] == 2
    assert restored["entry"]["latest_version"] == 2
    assert restored["revision"]["version"] == 2
    restored_live = services.knowledge.search_published(vic, query="canary bake")
    assert restored_live["items"][0]["version"] == 2
    # Restored entry starts a fresh max version without overwriting revision 3.
    v4 = services.knowledge.update_entry(
        alice,
        entry_id,
        summary="Fourth revision summary",
        change_note="After restore",
        expected_version=2,
    )
    assert v4["revision"]["version"] == 4
    assert v4["entry"]["max_version"] == 4
    all_versions = {
        item["version"] for item in services.knowledge.list_revisions(alice, entry_id)["items"]
    }
    assert {1, 2, 3, 4} <= all_versions
    # The restored v2 remains public while v4 is only a working draft.
    assert services.knowledge.get_entry(vic, entry_id)["revision"]["version"] == 2


def test_project_scopes_gate_reads_writes_review_publish_and_search(services):
    owner = _owner(services)
    alice, _ = _create_user(
        services, "alice", "knowledge_author", ["atlas"], password="Auth0r-Strong!Pass"
    )
    rita, _ = _create_user(
        services, "rita", "knowledge_manager", ["atlas"], password="Rev1ew-Strong!Pass"
    )
    vic, _ = _create_user(services, "vic", "viewer", password="V1ewer-Strong!Pass")
    payments = _publish(
        services,
        owner,
        project_id="payments",
        title="Payments incident runbook",
        content="Contact the payments on-call and freeze settlement batches during an incident.",
        tags=["payments", "incident"],
    )
    atlas = _publish(
        services, owner, project_id="atlas", title="Atlas runbook", content="Atlas rollout steps."
    )
    draft_other = services.knowledge.create_entry(
        owner, project_id="payments", title="Draft payments note", content="Not yet published."
    )["entry"]["id"]

    with pytest.raises(EnterpriseError) as no_write:
        services.knowledge.create_entry(
            alice, project_id="payments", title="Forbidden", content="Cannot author here."
        )
    assert no_write.value.code == "forbidden"
    assert services.knowledge.list_entries(alice)["items"][0]["id"] == atlas
    assert services.knowledge.list_entries(alice)["total"] == 1
    with pytest.raises(EnterpriseError) as no_read:
        services.knowledge.get_entry(alice, payments)
    assert no_read.value.code == "forbidden"
    with pytest.raises(EnterpriseError) as no_search:
        services.knowledge.search_published(alice, query="payments", project_id="payments")
    assert no_search.value.code == "forbidden"
    assert (
        services.knowledge.search_published(alice, query="settlement", project_id="atlas")[
            "total_matches"
        ]
        == 0
    )
    assert services.knowledge.search_published(alice, query="contact")["total_matches"] == 0
    # Global readers see published docs from both projects, never the draft.
    visible = services.knowledge.list_entries(vic)
    assert {item["id"] for item in visible["items"]} == {payments, atlas}
    assert (
        services.knowledge.search_published(vic, query="settlement batches")["items"][0]["entry_id"]
        == payments
    )
    with pytest.raises(EnterpriseError) as no_draft:
        services.knowledge.get_entry(vic, draft_other)
    assert no_draft.value.code == "knowledge_entry_not_found"
    # Project-bound manager can publish atlas but not payments.
    created = services.knowledge.create_entry(
        alice, project_id="atlas", title="Scoped review", content="Only atlas reviewers see this."
    )
    eid = created["entry"]["id"]
    services.knowledge.submit_review(alice, eid)
    with pytest.raises(EnterpriseError) as wrong_project_review:
        services.knowledge.review_revision(rita, payments, decision="approve")
    assert wrong_project_review.value.code == "forbidden"
    approved = services.knowledge.review_revision(rita, eid, decision="approve")
    assert approved["entry"]["status"] == "approved"
    with pytest.raises(EnterpriseError) as wrong_project_create:
        services.knowledge.create_entry(
            rita, project_id="payments", title="No", content="No access."
        )
    assert wrong_project_create.value.code == "forbidden"
    # Denied attempts are in the audit trail.
    denied = services.audit.list(actor="alice", outcome="denied")["items"]
    assert any(item["action"] == "knowledge.entry.create" for item in denied)
    assert any(item["action"] == "knowledge.search" for item in denied)


def test_overview_counts_and_list_filters_follow_visibility(services):
    owner = _owner(services)
    vic, _ = _create_user(services, "vic", "viewer", password="V1ewer-Strong!Pass")
    alice, _ = _create_user(
        services, "alice", "knowledge_author", ["atlas"], password="Auth0r-Strong!Pass"
    )
    _publish(services, owner, project_id="atlas", title="Published atlas")
    _publish(services, owner, project_id="payments", title="Published payments")
    services.knowledge.create_entry(
        owner, project_id="atlas", title="Draft atlas", content="Draft content."
    )
    services.knowledge.create_entry(
        owner, project_id="atlas", title="Review me", content="Pending content."
    )
    pending_id = next(
        item["id"] for item in services.knowledge.list_entries(owner, query="Review me")["items"]
    )
    services.knowledge.submit_review(owner, pending_id)

    viewer_overview = services.knowledge.overview(vic)
    assert viewer_overview["total"] == 2
    assert viewer_overview["by_status"]["published"] == 2
    assert viewer_overview["by_status"]["draft"] == 0
    assert viewer_overview["scope"] == "global"
    author_overview = services.knowledge.overview(alice)
    assert author_overview["scope"] == ["atlas"]
    assert author_overview["total"] == 3
    assert author_overview["by_status"]["published"] == 1
    assert author_overview["by_status"]["draft"] == 1
    assert author_overview["by_status"]["in_review"] == 1
    assert author_overview["projects"]["atlas"]["total"] == 3
    assert "payments" not in author_overview["projects"]

    filtered = services.knowledge.list_entries(owner, status="in_review")
    assert [item["title"] for item in filtered["items"]] == ["Review me"]
    assert (
        services.knowledge.list_entries(owner, project_id="atlas", tag="atlas-missing")["total"]
        == 0
    )
    page = services.knowledge.list_entries(owner, limit=2)
    assert len(page["items"]) == 2 and page["next_cursor"]
    second = services.knowledge.list_entries(owner, limit=2, cursor=page["next_cursor"])
    assert len(second["items"]) == 2 and second["next_cursor"] is None
    assert {item["id"] for item in page["items"]}.isdisjoint(
        {item["id"] for item in second["items"]}
    )
    with pytest.raises(EnterpriseError) as bad_cursor:
        services.knowledge.list_entries(owner, cursor="!!!not-base64!!!")
    assert bad_cursor.value.code == "invalid_cursor"
    with pytest.raises(EnterpriseError) as bad_status:
        services.knowledge.list_entries(owner, status="unknown-status")
    assert bad_status.value.code == "invalid_filter"


def test_delete_draft_validation_and_optimistic_revision_guards(services):
    alice, _ = _create_user(
        services, "alice", "knowledge_author", ["atlas"], password="Auth0r-Strong!Pass"
    )
    created = services.knowledge.create_entry(
        alice, project_id="atlas", title="Draft to delete", content="Draft."
    )
    eid = created["entry"]["id"]
    with pytest.raises(EnterpriseError) as stale:
        services.knowledge.update_entry(alice, eid, title="Stale edit", expected_version=2)
    assert stale.value.code == "revision_conflict"
    with pytest.raises(EnterpriseError) as invalid_version:
        services.knowledge.update_entry(alice, eid, title="Bool", expected_version=True)
    assert invalid_version.value.code == "invalid_expected_version"
    with pytest.raises(EnterpriseError) as nothing:
        services.knowledge.update_entry(alice, eid)
    assert nothing.value.code == "no_changes"
    with pytest.raises(EnterpriseError) as archive_draft:
        services.knowledge.archive_entry(alice, eid, reason="Only published can archive")
    assert archive_draft.value.code == "forbidden"  # author lacks knowledge.publish
    owner = _owner(services)
    with pytest.raises(EnterpriseError) as archive_unpublished:
        services.knowledge.archive_entry(owner, eid, reason="Only published can archive")
    assert archive_unpublished.value.code == "not_published"
    services.knowledge.submit_review(alice, eid)
    with pytest.raises(EnterpriseError) as delete_pending:
        services.knowledge.delete_entry(alice, eid)
    assert delete_pending.value.code == "revision_pending_review"
    services.knowledge.withdraw_review(alice, eid)
    services.knowledge.delete_entry(alice, eid)
    with pytest.raises(EnterpriseError) as gone:
        services.knowledge.get_entry(owner, eid)
    assert gone.value.code == "knowledge_entry_not_found"
    assert services.knowledge.list_entries(owner)["total"] == 0
    with pytest.raises(EnterpriseError) as no_restore:
        services.knowledge.restore_entry(owner, eid)
    assert no_restore.value.code == "knowledge_entry_not_found"

    for bad in (
        {"project_id": "x", "title": "T", "content": "C"},
        {"project_id": "atlas", "title": "", "content": "C"},
        {"project_id": "atlas", "title": "T", "content": "   "},
        {"project_id": "atlas", "title": "T", "content": "x" * 50001},
        {"project_id": "atlas", "title": "T", "content": "C", "summary": "s" * 601},
        {"project_id": "atlas", "title": "T", "content": "C", "tags": ["Bad Tag!"]},
        {"project_id": "atlas", "title": "T", "content": "C", "tags": [str(i) for i in range(21)]},
    ):
        with pytest.raises(EnterpriseError) as invalid:
            services.knowledge.create_entry(owner, **bad)
        assert invalid.value.code in ("invalid_project", "invalid_field")
    with pytest.raises(EnterpriseError) as no_entry:
        services.knowledge.get_entry(owner, "kb_000000000000")
    assert no_entry.value.code == "knowledge_entry_not_found"
    with pytest.raises(EnterpriseError) as bad_id:
        services.knowledge.get_entry(owner, "../../etc/passwd")
    assert bad_id.value.code == "knowledge_entry_not_found"


def test_lexical_search_ranks_title_and_tags_and_returns_snippets_only_for_published(services):
    owner = _owner(services)
    title_hit = _publish(
        services,
        owner,
        title="Rollback runbook",
        summary="Recovery steps",
        content="Use the previous image when a rollout regresses.",
        tags=["rollback"],
    )
    body_hit = _publish(
        services,
        owner,
        title="Routine maintenance",
        summary="Scheduled cleanups",
        content="If something breaks, inspect logs, then consider rollback as a last resort.",
        tags=["maintenance"],
    )
    chinese = _publish(
        services,
        owner,
        title="发布回滚手册",
        summary="上线失败时的恢复步骤",
        content="上线前先运行冒烟测试，失败时回滚镜像。",
        tags=["发布", "回滚"],
    )
    # Unpublished drafts with the same terms never enter retrieval.
    services.knowledge.create_entry(
        owner,
        project_id="atlas",
        title="Secret rollback draft",
        content="Unpublished rollback hypothesis only.",
    )
    results = services.knowledge.search_published(owner, query="rollback")
    ids = [item["entry_id"] for item in results["items"]]
    assert ids[0] == title_hit and body_hit in ids and chinese not in ids
    assert results["items"][0]["score"] > results["items"][1]["score"]
    assert results["items"][0]["snippet"]
    body_result = next(item for item in results["items"] if item["entry_id"] == body_hit)
    assert "rollback" in body_result["snippet"].lower()
    assert results["total_matches"] == 2
    limited = services.knowledge.search_published(owner, query="rollback", limit=1)
    assert limited["truncated"] is True and len(limited["items"]) == 1
    assert limited["items"][0]["entry_id"] == title_hit
    zh = services.knowledge.search_published(owner, query="回滚")
    assert zh["total_matches"] == 1 and zh["items"][0]["entry_id"] == chinese
    assert "回滚" in zh["items"][0]["snippet"]
    assert services.knowledge.search_published(owner, query="imaginary-term")["total_matches"] == 0
    with pytest.raises(EnterpriseError) as empty:
        services.knowledge.search_published(owner, query="   ")
    assert empty.value.code == "invalid_query"
    with pytest.raises(EnterpriseError) as bad_limit:
        services.knowledge.search_published(owner, query="rollback", limit=51)
    assert bad_limit.value.code == "invalid_limit"
    services.knowledge.archive_entry(owner, title_hit, reason="No longer current")
    after_archive = [
        item["entry_id"]
        for item in services.knowledge.search_published(owner, query="rollback")["items"]
    ]
    assert title_hit not in after_archive and body_hit in after_archive


def test_worker_context_uses_only_published_docs_in_project_and_respects_budget(services):
    owner = _owner(services)
    atlas = _publish(
        services,
        owner,
        project_id="atlas",
        title="Atlas rollback runbook",
        summary="Recovery steps",
        content="Rollback the atlas service to the previous digest when smoke checks fail.",
    )
    payments = _publish(
        services,
        owner,
        project_id="payments",
        title="Payments rollback runbook",
        content="Rollback settlement workers only after freezing the queue.",
    )
    draft = services.knowledge.create_entry(
        owner,
        project_id="atlas",
        title="Draft rollback notes",
        content="Rollback draft must never reach a prompt.",
    )["entry"]["id"]
    services.knowledge.create_entry(
        owner,
        project_id="atlas",
        title="Atlas rollback second page",
        content="Rollback guide for batch workers and cache invalidation.",
    )
    _publish(
        services,
        owner,
        project_id="budget",
        title="Long rollback manual",
        content="rollback procedure with verification " * 120,
    )
    items, summary = curated_knowledge_context_items(
        services.state,
        project_id="atlas",
        query="rollback smoke checks",
        budget_tokens=5000,
    )
    assert len(items) == 1
    assert items[0].source == "enterprise-kb"
    assert items[0].trust_class == "curated_knowledge"
    assert items[0].verified is False
    assert "Atlas rollback runbook" in items[0].content
    assert "Rollback the atlas service" in items[0].content
    assert "Payments" not in items[0].content and "draft" not in items[0].content
    assert (
        atlas in items[0].item_id
        and payments not in items[0].item_id
        and draft not in items[0].item_id
    )
    assert summary["published_matches"] == 1 and summary["items_used"] == 1
    assert summary["tokens"] <= summary["budget_tokens"] == 5000
    assert summary["tokens"] == items[0].token_cost

    # Unknown project / empty query / missing project produce nothing quietly.
    assert (
        curated_knowledge_context_items(
            services.state, project_id="atlas", query="", budget_tokens=5000
        )[0]
        == []
    )
    assert (
        curated_knowledge_context_items(
            services.state, project_id="", query="rollback", budget_tokens=5000
        )[0]
        == []
    )
    assert (
        curated_knowledge_context_items(
            services.state, project_id="other", query="rollback", budget_tokens=5000
        )[0]
        == []
    )
    # A tiny budget skips an item that cannot fit intact and marks truncation.
    tight_items, tight_summary = curated_knowledge_context_items(
        services.state, project_id="budget", query="rollback", budget_tokens=128
    )
    assert tight_items == []
    assert tight_summary["truncated"] is True
    assert tight_summary["published_matches"] >= 1
    # Unpublished draft is never eligible, even for a term unique to its body.
    assert (
        curated_knowledge_context_items(
            services.state, project_id="atlas", query="hypothesis prompt", budget_tokens=5000
        )[0]
        == []
    )


def test_mutations_are_audited_without_leaking_content_or_credentials(services):
    owner = _owner(services)
    _create_user(services, "alice", "viewer", password="V1ewer-Strong!Pass")
    events = services.audit.list(limit=200)["items"]
    actions = {item["action"] for item in events}
    assert "access.user.created" in actions
    entry_id = _publish(services, owner)
    created = services.knowledge.create_entry(
        owner, project_id="atlas", title="Audited note", content="SECRET-CONTENT-MARKER"
    )["entry"]["id"]
    services.knowledge.update_entry(owner, created, content="SECRET-CONTENT-MARKER v2")
    services.knowledge.submit_review(owner, created)
    services.knowledge.review_revision(owner, created, decision="reject", note="needs source")
    services.knowledge.archive_entry(owner, entry_id, reason="done")
    services.knowledge.restore_entry(owner, entry_id)
    actions = {item["action"] for item in services.audit.list(limit=200)["items"]}
    assert {
        "knowledge.entry.created",
        "knowledge.entry.updated",
        "knowledge.revision.submitted",
        "knowledge.revision.rejected",
        "knowledge.revision.approved",
        "knowledge.revision.published",
        "knowledge.entry.archived",
        "knowledge.entry.restored",
    } <= actions
    serialized = str(services.audit.list(limit=200))
    assert "SECRET-CONTENT-MARKER" not in serialized
    assert "owner-secret-pw" not in serialized
    assert "password_hash" not in serialized


def test_worker_hook_injects_published_curated_knowledge_for_exact_project(services, monkeypatch):
    owner = _owner(services)
    _publish(
        services,
        owner,
        project_id="atlas",
        title="Atlas rollback runbook",
        content="Rollback the atlas deployment to the previous digest when smoke checks fail.",
    )
    _publish(
        services,
        owner,
        project_id="payments",
        title="Payments rollback runbook",
        content="Rollback payments workers only after freezing the settlement queue.",
    )
    monkeypatch.delenv("UC_KNOWLEDGE_STAGE", raising=False)
    monkeypatch.setenv("UC_ENTERPRISE_KB_CONTEXT", "1")
    monkeypatch.setenv("UC_KNOWLEDGE_RETRIEVAL_BUDGET_TOKENS", "1000")
    worker = Worker(worker_id="enterprise-kb-test", engine=None)

    async def fake_state():
        return services.state

    worker._domain_state = fake_state
    subtask = Subtask(
        id="s-kb",
        parent_id="t-kb",
        project_id="atlas",
        description="How should I rollback the atlas deployment after a failed smoke check?",
        user_request="Fix the failing release",
    )
    items, summary = asyncio.run(worker._knowledge_context_items(subtask))
    assert len(items) == 1
    assert items[0].source == "enterprise-kb"
    assert "Atlas rollback runbook" in items[0].content
    assert "Payments rollback" not in items[0].content
    curated = summary["curated_knowledge"]
    assert curated["published_matches"] == 1 and curated["items_used"] == 1
    assert curated["tokens"] == items[0].token_cost
    assert "claims_used" not in summary  # knowledge claims stay gated/off at disabled stage

    other_project = Subtask(
        id="s-other",
        parent_id="t-other",
        project_id="web",
        description="Rollback atlas deployment?",
    )
    other_items, other_summary = asyncio.run(worker._knowledge_context_items(other_project))
    assert other_items == [] and other_summary == {}

    monkeypatch.setenv("UC_ENTERPRISE_KB_CONTEXT", "0")
    disabled_items, disabled_summary = asyncio.run(worker._knowledge_context_items(subtask))
    assert disabled_items == [] and disabled_summary == {}


def test_delete_rechecks_lifecycle_under_the_delete_transaction(services, monkeypatch):
    alice, _ = _create_user(
        services, "alice", "knowledge_author", ["atlas"], password="Auth0r-Strong!Pass"
    )
    created = services.knowledge.create_entry(
        alice, project_id="atlas", title="Concurrent draft", content="Draft content."
    )
    entry_id = created["entry"]["id"]
    owner = _owner(services)
    original_transaction = services.state.transaction
    raced = False

    def publish_before_delete_transaction():
        nonlocal raced
        if not raced:
            raced = True
            # Simulate another reviewer publishing after delete_entry's initial
            # permission/lifecycle snapshot but before its delete transaction.
            services.knowledge.submit_review(owner, entry_id, expected_version=1)
            services.knowledge.review_revision(
                owner, entry_id, decision="approve", note="Ready", expected_version=1
            )
            services.knowledge.publish_revision(owner, entry_id, expected_version=1)
        return original_transaction()

    monkeypatch.setattr(services.state, "transaction", publish_before_delete_transaction)
    with pytest.raises(EnterpriseError) as blocked:
        services.knowledge.delete_entry(alice, entry_id)
    assert raced is True
    assert blocked.value.code == "delete_published_forbidden"
    still_there = services.knowledge.get_entry(owner, entry_id)
    assert still_there["entry"]["status"] == "published"
    assert still_there["entry"]["published_version"] == 1


def test_knowledge_mutation_and_audit_event_commit_or_rollback_together(services, monkeypatch):
    owner = _owner(services)
    original_append = services.audit.append

    def failing_audit(*args, **kwargs):
        if kwargs.get("action") == "knowledge.entry.created":
            raise RuntimeError("simulated audit storage failure")
        return original_append(*args, **kwargs)

    monkeypatch.setattr(services.audit, "append", failing_audit)
    with pytest.raises(RuntimeError):
        services.knowledge.create_entry(
            owner, project_id="atlas", title="Atomic draft", content="Must roll back."
        )
    assert services.knowledge.list_entries(owner)["total"] == 0

    monkeypatch.setattr(services.audit, "append", original_append)
    created = services.knowledge.create_entry(
        owner, project_id="atlas", title="Atomic draft", content="Original content."
    )
    entry_id = created["entry"]["id"]

    def failing_update(*args, **kwargs):
        if kwargs.get("action") == "knowledge.entry.updated":
            raise RuntimeError("simulated audit storage failure")
        return original_append(*args, **kwargs)

    monkeypatch.setattr(services.audit, "append", failing_update)
    with pytest.raises(RuntimeError):
        services.knowledge.update_entry(owner, entry_id, title="Changed title")
    current = services.knowledge.get_entry(owner, entry_id)
    assert current["revision"]["title"] == "Atomic draft"
    assert current["revision"]["content"] == "Original content."
    assert current["revision"]["version"] == 1
