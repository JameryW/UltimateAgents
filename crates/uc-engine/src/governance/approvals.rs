//! Durable home for tool approvals.
//!
//! One namespace (`approvals`) of [`ToolApproval`] documents keyed by the request's
//! deterministic id. Every state change is a compare-and-swap, so two humans
//! clicking "approve" at the same time cannot both win, and a single permit cannot
//! be consumed twice.
//!
//! ## Why the store is separate from the attention board
//!
//! An approval *is* a decision item, and the board is what the human sees. But the
//! board is a projection: it can be cleared, re-raised, or lost on a restart without
//! changing what is allowed. The permit itself therefore lives here, and the board
//! only carries a pointer (`attention item → approval id`). Losing the worklist item
//! must not silently grant or revoke anything.

use std::sync::Arc;

use chrono::{DateTime, Duration, Utc};

use uc_types::governance::{
    ApprovalError, ApprovalState, Principal, ToolApproval, APPROVAL_TTL_MINUTES,
};

use super::record_store::{NamespacedStore, RecordError, RecordStore};

/// Namespace holding every approval document.
pub const APPROVAL_NAMESPACE: &str = "approvals";

#[derive(Debug)]
pub enum ApprovalStoreError {
    Store(RecordError),
    /// The decision was refused by the approval's own invariants.
    Refused(ApprovalError),
    NotFound {
        id: String,
    },
    InvalidCursor {
        cursor: String,
    },
}

impl std::fmt::Display for ApprovalStoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ApprovalStoreError::Store(error) => write!(f, "approval store: {error}"),
            ApprovalStoreError::Refused(error) => write!(f, "{error}"),
            ApprovalStoreError::NotFound { id } => write!(f, "approval {id} does not exist"),
            ApprovalStoreError::InvalidCursor { cursor } => {
                write!(f, "invalid approval cursor '{cursor}'")
            }
        }
    }
}

impl From<RecordError> for ApprovalStoreError {
    fn from(error: RecordError) -> Self {
        ApprovalStoreError::Store(error)
    }
}

/// Approval documents over a [`RecordStore`].
#[derive(Clone)]
pub struct ApprovalStore {
    view: NamespacedStore,
}

impl std::fmt::Debug for ApprovalStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ApprovalStore")
            .field("durable", &self.view.is_durable())
            .finish_non_exhaustive()
    }
}

impl ApprovalStore {
    pub fn new(records: Arc<dyn RecordStore>) -> Self {
        Self {
            view: NamespacedStore::new(records, APPROVAL_NAMESPACE),
        }
    }

    pub fn is_durable(&self) -> bool {
        self.view.is_durable()
    }

    /// Record a request.
    ///
    /// Returns `(approval, created)`. A repeated request while the same action
    /// already has a live pending/approved document is not an error: it
    /// converges on that document, which keeps an agent's retry loop from
    /// filling the worklist with duplicates. Once the previous document is
    /// terminal (rejected/expired/used) or has lapsed, the request creates a
    /// fresh pending generation with its own key and `created = true`.
    pub async fn request(
        &self,
        approval: ToolApproval,
    ) -> Result<(ToolApproval, bool), ApprovalStoreError> {
        let now = approval.requested_at;
        match self.view.put(&approval.id, &approval, Some(0)).await {
            Ok(_) => return Ok((approval, true)),
            Err(RecordError::Conflict { .. }) => {}
            Err(error) => return Err(error.into()),
        }

        // The base key already exists. A live pending/approved document for
        // the same request material (including a previously allocated
        // generation suffix) is the idempotent answer.
        if let Some(existing) = self.live_matching_request(&approval, now).await? {
            return Ok((existing, false));
        }

        // Base key is terminal or lapsed and no live generation exists: create
        // a fresh pending document. Suffixes keep generations distinct without
        // changing the base hash or the first request's id.
        let mut generation: u64 = 2;
        loop {
            let candidate_id = format!("{}-{}", approval.id, generation);
            let mut candidate = approval.clone();
            candidate.id = candidate_id.clone();
            match self.view.put(&candidate_id, &candidate, Some(0)).await {
                Ok(_) => return Ok((candidate, true)),
                Err(RecordError::Conflict { .. }) => {
                    if let Some((existing, _version)) =
                        self.view.get::<ToolApproval>(&candidate_id).await?
                    {
                        if live_for_request(&existing, &approval, now) {
                            return Ok((existing, false));
                        }
                    }
                    generation = generation.saturating_add(1);
                }
                Err(error) => return Err(error.into()),
            }
        }
    }

    async fn live_matching_request(
        &self,
        approval: &ToolApproval,
        now: DateTime<Utc>,
    ) -> Result<Option<ToolApproval>, ApprovalStoreError> {
        let mut live: Vec<ToolApproval> = Vec::new();
        for state in [ApprovalState::Pending, ApprovalState::Approved] {
            live.extend(
                self.view
                    .list_eq::<ToolApproval>("state", state.as_str())
                    .await?
                    .into_iter()
                    .map(|(candidate, _version)| candidate)
                    .filter(|candidate| live_for_request(candidate, approval, now)),
            );
        }
        live.sort_by(|a, b| {
            a.requested_at
                .cmp(&b.requested_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        Ok(live.into_iter().next())
    }

    pub async fn get(&self, id: &str) -> Result<Option<(ToolApproval, u64)>, ApprovalStoreError> {
        Ok(self.view.get::<ToolApproval>(id).await?)
    }

    /// Every approval in `state` (all states when `None`), newest first.
    pub async fn list(
        &self,
        state: Option<ApprovalState>,
        limit: usize,
    ) -> Result<Vec<ToolApproval>, ApprovalStoreError> {
        self.list_page(state, limit, 0).await
    }

    /// One page of the queue, newest first.
    ///
    /// `offset` exists so an operator can export the whole history: `limit` is
    /// capped by the transport (500), and a single page is not an audit. The order
    /// is the same for every page (`requested_at` descending, `id` as the final
    /// tiebreak in `list`'s sort), so a caller that pages while the corpus grows
    /// can still see every document that existed when it started.
    pub async fn list_page(
        &self,
        state: Option<ApprovalState>,
        limit: usize,
        offset: usize,
    ) -> Result<Vec<ToolApproval>, ApprovalStoreError> {
        let stored = match state {
            Some(state) => {
                self.view
                    .list_eq::<ToolApproval>("state", state.as_str())
                    .await?
            }
            None => self.view.list_all::<ToolApproval>().await?,
        };
        let mut approvals: Vec<ToolApproval> = stored
            .into_iter()
            .map(|(approval, _version)| approval)
            .filter(|approval| state.is_none_or(|state| approval.state == state))
            .collect();
        approvals.sort_by(|a, b| {
            b.requested_at
                .cmp(&a.requested_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        Ok(approvals.into_iter().skip(offset).take(limit).collect())
    }

    /// Cursor-paginated listing for stable audit exports.
    ///
    /// The cursor anchors the last emitted `(requested_at, id)` position in the
    /// newest-first order. Records created after the first page sort ahead of
    /// the anchor; records whose state changes leave the filtered result but do
    /// not shift the anchor, so remaining pages cannot skip a record.
    pub async fn list_page_cursor(
        &self,
        state: Option<ApprovalState>,
        limit: usize,
        cursor: Option<&str>,
    ) -> Result<(Vec<ToolApproval>, Option<String>), ApprovalStoreError> {
        let stored = match state {
            Some(state) => {
                self.view
                    .list_eq::<ToolApproval>("state", state.as_str())
                    .await?
            }
            None => self.view.list_all::<ToolApproval>().await?,
        };
        let mut approvals: Vec<ToolApproval> = stored
            .into_iter()
            .map(|(approval, _version)| approval)
            .collect();
        approvals.sort_by(|a, b| {
            b.requested_at
                .cmp(&a.requested_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        if let Some(cursor) = cursor.filter(|value| !value.is_empty()) {
            let anchor = decode_approval_cursor(cursor)?;
            approvals.retain(|approval| {
                approval.requested_at < anchor.0
                    || (approval.requested_at == anchor.0 && approval.id > anchor.1)
            });
        }
        let has_more = approvals.len() > limit;
        let page: Vec<ToolApproval> = approvals.into_iter().take(limit).collect();
        let next_cursor = if has_more {
            page.last().map(encode_approval_cursor)
        } else {
            None
        };
        Ok((page, next_cursor))
    }

    /// A human allows the request.
    pub async fn approve(
        &self,
        id: &str,
        by: &Principal,
        note: Option<String>,
        now: DateTime<Utc>,
    ) -> Result<ToolApproval, ApprovalStoreError> {
        self.decide(id, by, note, now, true).await
    }

    /// A human refuses the request.
    pub async fn reject(
        &self,
        id: &str,
        by: &Principal,
        note: Option<String>,
        now: DateTime<Utc>,
    ) -> Result<ToolApproval, ApprovalStoreError> {
        self.decide(id, by, note, now, false).await
    }

    async fn decide(
        &self,
        id: &str,
        by: &Principal,
        note: Option<String>,
        now: DateTime<Utc>,
        allow: bool,
    ) -> Result<ToolApproval, ApprovalStoreError> {
        // Bounded CAS retry: a decision races only with another decision or a
        // consume, both of which end the document's pending state.
        for _ in 0..3 {
            let Some((approval, version)) = self.get(id).await? else {
                return Err(ApprovalStoreError::NotFound { id: id.to_string() });
            };
            let next = if allow {
                approval.approve(by, note.clone(), now)
            } else {
                approval.reject(by, note.clone(), now)
            }
            .map_err(ApprovalStoreError::Refused)?;
            match self.view.put(id, &next, Some(version)).await {
                Ok(_) => {
                    tracing::info!(
                        approval = %id,
                        state = next.state.as_str(),
                        decided_by = %by.id,
                        "tool approval decided"
                    );
                    return Ok(next);
                }
                Err(RecordError::Conflict { .. }) => continue,
                Err(error) => return Err(error.into()),
            }
        }
        Err(ApprovalStoreError::Refused(ApprovalError::NotPending {
            state: ApprovalState::Pending,
        }))
    }

    /// Find a usable permit without spending it.
    ///
    /// The policy engine looks first and consumes last, so a permit is never burned
    /// by a call that ends up denied for an unrelated reason (missing mandate,
    /// project scope, …). Oldest decision wins.
    pub async fn find_approved(
        &self,
        tool: &str,
        case_id: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<Option<ToolApproval>, ApprovalStoreError> {
        let mut candidates: Vec<ToolApproval> = self
            .view
            .list_eq::<ToolApproval>("state", ApprovalState::Approved.as_str())
            .await?
            .into_iter()
            .map(|(approval, _version)| approval)
            .filter(|approval| approval.is_usable(now) && approval.covers(tool, case_id))
            .collect();
        candidates.sort_by_key(|approval| approval.decided_at.unwrap_or(approval.requested_at));
        Ok(candidates.into_iter().next())
    }

    /// Spend one specific permit. Fails if it is no longer usable (expired, already
    /// spent by a concurrent call, or rejected in the meantime).
    pub async fn consume(
        &self,
        id: &str,
        now: DateTime<Utc>,
    ) -> Result<ToolApproval, ApprovalStoreError> {
        for _ in 0..3 {
            let Some((approval, version)) = self.get(id).await? else {
                return Err(ApprovalStoreError::NotFound { id: id.to_string() });
            };
            let used = approval.consume(now).map_err(ApprovalStoreError::Refused)?;
            match self.view.put(id, &used, Some(version)).await {
                Ok(_) => {
                    tracing::info!(approval = %id, "human approval consumed");
                    return Ok(used);
                }
                Err(RecordError::Conflict { .. }) => continue,
                Err(error) => return Err(error.into()),
            }
        }
        Err(ApprovalStoreError::Refused(ApprovalError::NotUsable {
            state: ApprovalState::Approved,
        }))
    }

    /// Consume one usable permit for `(tool, case_id)`, if any.
    ///
    /// This is the call the policy engine makes for a human-tier tool. It is
    /// deliberately a write: consume-and-return makes the permit single-use, and the
    /// CAS means two concurrent authorized calls cannot both spend the same consent.
    /// The oldest approved permit wins, so a human's earlier decision is used first.
    pub async fn consume_approved(
        &self,
        tool: &str,
        case_id: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<Option<ToolApproval>, ApprovalStoreError> {
        let mut candidates: Vec<(ToolApproval, u64)> = self
            .view
            .list_eq::<ToolApproval>("state", ApprovalState::Approved.as_str())
            .await?
            .into_iter()
            .filter(|(approval, _version)| {
                approval.is_usable(now) && approval.covers(tool, case_id)
            })
            .collect();
        candidates.sort_by_key(|(approval, _version)| {
            approval.decided_at.unwrap_or(approval.requested_at)
        });
        for (approval, version) in candidates {
            let used = match approval.consume(now) {
                Ok(used) => used,
                Err(_) => continue,
            };
            match self.view.put(&used.id, &used, Some(version)).await {
                Ok(_) => {
                    tracing::info!(
                        approval = %used.id,
                        tool = %tool,
                        case_id = case_id.unwrap_or(""),
                        "human approval consumed"
                    );
                    return Ok(Some(used));
                }
                // Another caller spent it first: try the next candidate.
                Err(RecordError::Conflict { .. }) => continue,
                Err(error) => return Err(error.into()),
            }
        }
        Ok(None)
    }

    /// Move undecided requests whose lifetime ran out to `Expired`.
    ///
    /// A sweeper (boot, or a periodic tick) calls this so the worklist does not
    /// accumulate questions nobody can answer any more.
    pub async fn expire_stale(
        &self,
        now: DateTime<Utc>,
        limit: usize,
    ) -> Result<usize, ApprovalStoreError> {
        let pending: Vec<(ToolApproval, u64)> = self
            .view
            .list_eq::<ToolApproval>("state", ApprovalState::Pending.as_str())
            .await?
            .into_iter()
            .filter(|(approval, _version)| approval.is_pending() && now >= approval.expires_at)
            .take(limit)
            .collect();
        let mut expired = 0;
        for (approval, version) in pending {
            let next = match approval.expire(now) {
                Ok(next) => next,
                Err(_) => continue,
            };
            match self.view.put(&next.id, &next, Some(version)).await {
                Ok(_) => expired += 1,
                Err(RecordError::Conflict { .. }) => {}
                Err(error) => return Err(error.into()),
            }
        }
        Ok(expired)
    }

    /// Default lifetime, exposed so gateways and tests agree on it.
    pub fn default_ttl() -> Duration {
        Duration::minutes(APPROVAL_TTL_MINUTES)
    }
}

/// Same request material as the base approval id. Reason, TTL and wall-clock
/// time are deliberately not part of the identity; a retry while the request is
/// live must converge even if its human-readable reason changed.
fn same_request_material(left: &ToolApproval, right: &ToolApproval) -> bool {
    left.request.tool == right.request.tool
        && left.request.case_id == right.request.case_id
        && left.request.action_digest == right.request.action_digest
        && left.request.requested_by == right.request.requested_by
}

/// A request can absorb retries only while it is a live pending question or a
/// live unused permit. Rejected, expired and used documents never block a new
/// request.
fn live_for_request(existing: &ToolApproval, requested: &ToolApproval, now: DateTime<Utc>) -> bool {
    matches!(
        existing.state,
        ApprovalState::Pending | ApprovalState::Approved
    ) && now < existing.expires_at
        && same_request_material(existing, requested)
}

fn encode_approval_cursor(approval: &ToolApproval) -> String {
    format!("{}|{}", approval.requested_at.to_rfc3339(), approval.id)
}

fn decode_approval_cursor(cursor: &str) -> Result<(DateTime<Utc>, String), ApprovalStoreError> {
    let invalid = || ApprovalStoreError::InvalidCursor {
        cursor: cursor.to_string(),
    };
    let (timestamp, id) = cursor.split_once('|').ok_or_else(invalid)?;
    if id.is_empty() {
        return Err(invalid());
    }
    let requested_at = DateTime::parse_from_rfc3339(timestamp)
        .map_err(|_| invalid())?
        .with_timezone(&Utc);
    Ok((requested_at, id.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::governance::record_store::InMemoryRecordStore;
    use uc_types::governance::ApprovalRequest;

    fn now() -> DateTime<Utc> {
        DateTime::parse_from_rfc3339("2026-01-01T00:00:00Z")
            .unwrap()
            .with_timezone(&Utc)
    }

    fn store() -> ApprovalStore {
        let records: Arc<dyn RecordStore> = Arc::new(InMemoryRecordStore::new());
        ApprovalStore::new(records)
    }

    fn request(tool: &str, case: Option<&str>) -> ToolApproval {
        ToolApproval::request(
            ApprovalRequest {
                tool: tool.to_string(),
                case_id: case.map(str::to_string),
                project_id: Some("proj".to_string()),
                action_digest: Some("args".to_string()),
                requested_by: Principal::agent("executor"),
                reason: None,
            },
            now(),
            None,
        )
    }

    #[tokio::test]
    async fn a_repeated_request_converges_instead_of_duplicating() {
        let store = store();
        let approval = request("scale_workers", Some("case-1"));
        let (first, created) = store.request(approval.clone()).await.unwrap();
        assert!(created);
        let (second, created) = store.request(approval).await.unwrap();
        assert!(!created, "a retry must not create a second approval");
        assert_eq!(first.id, second.id);
        assert_eq!(store.list(None, 10).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn a_terminal_request_can_be_raised_again_as_a_new_pending_generation() {
        let store = store();
        let approval = request("scale_workers", Some("case-1"));
        let (first, created) = store.request(approval.clone()).await.unwrap();
        assert!(created);
        store
            .approve(&first.id, &Principal::user("alice"), None, now())
            .await
            .unwrap();
        let spent = store
            .consume_approved("scale_workers", Some("case-1"), now())
            .await
            .unwrap()
            .expect("usable permit");
        assert_eq!(spent.id, first.id);
        assert_eq!(spent.state, ApprovalState::Used);

        let (second, created) = store.request(approval.clone()).await.unwrap();
        assert!(created, "a terminal approval must not absorb a new request");
        assert_ne!(second.id, first.id);
        assert_eq!(second.state, ApprovalState::Pending);
        assert!(second.is_decidable(now()));

        let (retry, created) = store.request(approval).await.unwrap();
        assert!(!created, "retrying the live generation remains idempotent");
        assert_eq!(retry.id, second.id);
    }

    #[tokio::test]
    async fn approval_lookups_see_permits_beyond_the_first_500_keys() {
        let store = store();
        let usher = request("other_tool", Some("clutter"));
        let approved_clutter = usher
            .approve(&Principal::user("alice"), None, now())
            .unwrap();
        for index in 0..520 {
            let mut old = approved_clutter.clone();
            old.id = format!("000-clutter-{index:04}");
            old.request.case_id = Some(format!("clutter-{index}"));
            store.view.put(&old.id, &old, Some(0)).await.unwrap();
        }
        let target = request("target_tool", Some("target-case"));
        let (pending, _) = store.request(target).await.unwrap();
        store
            .approve(&pending.id, &Principal::user("alice"), None, now())
            .await
            .unwrap();

        let found = store
            .find_approved("target_tool", Some("target-case"), now())
            .await
            .unwrap()
            .expect("target permit sorts after the old key window");
        assert_eq!(found.id, pending.id);
        let all = store.list_page(None, 1000, 0).await.unwrap();
        assert_eq!(all.len(), 521, "listing is not capped at 512 documents");
        let consumed = store
            .consume_approved("target_tool", Some("target-case"), now())
            .await
            .unwrap()
            .expect("target permit is consumable");
        assert_eq!(consumed.id, pending.id);
    }

    #[tokio::test]
    async fn approve_then_consume_spends_the_permit_exactly_once() {
        let store = store();
        let (approval, _) = store
            .request(request("scale_workers", Some("case-1")))
            .await
            .unwrap();
        assert!(
            store
                .consume_approved("scale_workers", Some("case-1"), now())
                .await
                .unwrap()
                .is_none(),
            "a pending request is not a permit"
        );

        store
            .approve(
                &approval.id,
                &Principal::user("alice"),
                Some("ok".into()),
                now(),
            )
            .await
            .unwrap();
        let spent = store
            .consume_approved("scale_workers", Some("case-1"), now())
            .await
            .unwrap()
            .expect("approved permits are usable");
        assert_eq!(spent.state, ApprovalState::Used);
        assert_eq!(
            store
                .consume_approved("scale_workers", Some("case-1"), now())
                .await
                .unwrap(),
            None,
            "single use"
        );
    }

    #[tokio::test]
    async fn peeking_does_not_spend_the_permit() {
        let store = store();
        let (approval, _) = store
            .request(request("scale_workers", Some("case-1")))
            .await
            .unwrap();
        store
            .approve(&approval.id, &Principal::user("alice"), None, now())
            .await
            .unwrap();
        let peeked = store
            .find_approved("scale_workers", Some("case-1"), now())
            .await
            .unwrap()
            .expect("approved permits are visible");
        assert_eq!(peeked.state, ApprovalState::Approved);
        // Still usable after a pure read.
        let spent = store
            .consume(&peeked.id, now())
            .await
            .expect("consuming the peeked permit");
        assert_eq!(spent.state, ApprovalState::Used);
        assert!(
            store.consume(&peeked.id, now()).await.is_err(),
            "second consume must fail"
        );
    }

    #[tokio::test]
    async fn a_permit_covers_only_its_own_tool_and_case() {
        let store = store();
        let (approval, _) = store
            .request(request("scale_workers", Some("case-1")))
            .await
            .unwrap();
        store
            .approve(&approval.id, &Principal::user("alice"), None, now())
            .await
            .unwrap();
        assert!(store
            .consume_approved("docker_run", Some("case-1"), now())
            .await
            .unwrap()
            .is_none());
        assert!(store
            .consume_approved("scale_workers", Some("case-2"), now())
            .await
            .unwrap()
            .is_none());
        assert!(store
            .consume_approved("scale_workers", None, now())
            .await
            .unwrap()
            .is_none());
        assert!(store
            .consume_approved("scale_workers", Some("case-1"), now())
            .await
            .unwrap()
            .is_some());
    }

    #[tokio::test]
    async fn pages_walk_the_whole_queue_without_gaps_or_repeats() {
        let store = store();
        for index in 0..5 {
            let approval = ToolApproval::request(
                ApprovalRequest {
                    tool: "scale_workers".to_string(),
                    case_id: Some(format!("case-{index}")),
                    project_id: None,
                    action_digest: Some(format!("args-{index}")),
                    requested_by: Principal::agent("executor"),
                    reason: None,
                },
                now() + Duration::seconds(index as i64),
                None,
            );
            store.request(approval).await.unwrap();
        }
        let first = store.list_page(None, 2, 0).await.unwrap();
        let second = store.list_page(None, 2, 2).await.unwrap();
        let third = store.list_page(None, 2, 4).await.unwrap();
        assert_eq!(first.len(), 2);
        assert_eq!(second.len(), 2);
        assert_eq!(third.len(), 1);
        let ids: Vec<&str> = first
            .iter()
            .chain(second.iter())
            .chain(third.iter())
            .map(|approval| approval.id.as_str())
            .collect();
        let mut sorted = ids.clone();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(sorted.len(), 5, "every document exactly once");
        // Newest first, across the page boundary.
        let mut times: Vec<_> = first
            .iter()
            .chain(second.iter())
            .chain(third.iter())
            .map(|approval| approval.requested_at)
            .collect();
        let descending = times.clone();
        times.sort_by(|a, b| b.cmp(a));
        assert_eq!(times, descending);
    }

    #[tokio::test]
    async fn cursor_pages_do_not_skip_when_a_pending_row_changes_state() {
        let store = store();
        let mut ids = Vec::new();
        for index in 0..5 {
            let approval = ToolApproval::request(
                ApprovalRequest {
                    tool: "scale_workers".to_string(),
                    case_id: Some(format!("cursor-case-{index}")),
                    project_id: None,
                    action_digest: Some(format!("cursor-args-{index}")),
                    requested_by: Principal::agent("executor"),
                    reason: None,
                },
                now() + Duration::seconds(index as i64),
                None,
            );
            let (stored, _) = store.request(approval).await.unwrap();
            ids.push(stored.id);
        }

        let (first, cursor) = store
            .list_page_cursor(Some(ApprovalState::Pending), 2, None)
            .await
            .unwrap();
        assert_eq!(first.len(), 2);
        let cursor = cursor.expect("more pending rows remain");

        // Resolve a row that has not been emitted yet. Offset-based paging
        // would shift `cursor-case-2` out of the next page.
        store
            .reject(&ids[1], &Principal::user("alice"), None, now())
            .await
            .unwrap();

        let (second, next) = store
            .list_page_cursor(Some(ApprovalState::Pending), 2, Some(&cursor))
            .await
            .unwrap();
        let cases: Vec<String> = first
            .into_iter()
            .chain(second)
            .filter_map(|approval| approval.request.case_id)
            .collect();
        assert_eq!(
            cases,
            vec![
                "cursor-case-4".to_string(),
                "cursor-case-3".to_string(),
                "cursor-case-2".to_string(),
                "cursor-case-0".to_string(),
            ]
        );
        assert!(next.is_none());
    }

    #[tokio::test]
    async fn a_malformed_cursor_is_rejected() {
        let store = store();
        let error = store
            .list_page_cursor(None, 10, Some("not-a-cursor"))
            .await
            .expect_err("malformed cursor");
        assert!(matches!(error, ApprovalStoreError::InvalidCursor { .. }));
    }

    #[tokio::test]
    async fn an_agent_cannot_decide_its_own_request() {
        let store = store();
        let (approval, _) = store.request(request("scale_workers", None)).await.unwrap();
        let error = store
            .approve(&approval.id, &Principal::agent("executor"), None, now())
            .await
            .expect_err("agents cannot approve");
        assert!(matches!(error, ApprovalStoreError::Refused(_)));
        let error = store
            .approve(&approval.id, &Principal::service("ci"), None, now())
            .await
            .expect_err("services cannot approve");
        assert!(matches!(error, ApprovalStoreError::Refused(_)));
    }

    #[tokio::test]
    async fn rejecting_ends_the_request_and_never_yields_a_permit() {
        let store = store();
        let (approval, _) = store
            .request(request("docker_run", Some("case-3")))
            .await
            .unwrap();
        let rejected = store
            .reject(
                &approval.id,
                &Principal::user("alice"),
                Some("no".into()),
                now(),
            )
            .await
            .unwrap();
        assert_eq!(rejected.state, ApprovalState::Rejected);
        assert!(store
            .consume_approved("docker_run", Some("case-3"), now())
            .await
            .unwrap()
            .is_none());
        // A rejected request cannot be approved afterwards.
        assert!(store
            .approve(&approval.id, &Principal::user("alice"), None, now())
            .await
            .is_err());
    }

    #[tokio::test]
    async fn the_sweeper_expires_what_nobody_answered() {
        let store = store();
        store.request(request("scale_workers", None)).await.unwrap();
        assert_eq!(store.expire_stale(now(), 32).await.unwrap(), 0, "not yet");
        let later = now() + Duration::minutes(APPROVAL_TTL_MINUTES + 1);
        assert_eq!(store.expire_stale(later, 32).await.unwrap(), 1);
        let listed = store.list(Some(ApprovalState::Expired), 10).await.unwrap();
        assert_eq!(listed.len(), 1);
        assert!(store
            .consume_approved("scale_workers", None, later)
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn an_expired_permit_is_not_usable() {
        let store = store();
        let (approval, _) = store.request(request("scale_workers", None)).await.unwrap();
        store
            .approve(&approval.id, &Principal::user("alice"), None, now())
            .await
            .unwrap();
        let later = now() + Duration::minutes(APPROVAL_TTL_MINUTES + 1);
        assert!(store
            .consume_approved("scale_workers", None, later)
            .await
            .unwrap()
            .is_none());
    }
}
