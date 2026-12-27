# Enterprise governance control plane

Status: implemented (control-plane layer) · Scope: Dashboard RBAC + curated knowledge management
Code: `python/ultimate_agents/enterprise/`, `python/ultimate_agents/dashboard/enterprise_api.py`, `dashboard/src/components/panels/Enterprise*.tsx`

## 1. Problem and boundary

The public product page presents an **illustrative** enterprise governance console.
This document describes the real control plane behind it: durable users and roles,
project-scoped access, an immutable audit trail, and a curated knowledge base with
independent review, publishing, archive/restore and bounded runtime retrieval.

The enterprise layer deliberately does **not** replace or duplicate two existing
authorities:

| Plane | Authority | Governs |
| --- | --- | --- |
| Agent / tool execution | Rust `PolicyEngine` (`crates/uc-types/src/governance/policy.rs`) | What an agent, worker or operator may do to tools; mandates, project isolation and human-approval gates for agent actions |
| Evidence-first memory | Python `EpistemicGate` / `EvidenceLedger` / `KnowledgePages` (`UC_KNOWLEDGE_STAGE`) | Whether attempt-scoped claims may be promoted or read as graph/repository knowledge |
| **Enterprise control plane (new)** | `ultimate_agents.enterprise` | Who may call Dashboard/Governance REST APIs, and how curated human-reviewed knowledge is authored, published and retrieved |

The UI states this separation explicitly. No permission, role or knowledge mutation
is allowed to imply that content is true, or that high relevance grants access.

## 2. Identity and session model

Two principal kinds share the existing Dashboard login endpoint:

1. **Owner** — the environment-configured account (`DASHBOARD_USERNAME` +
   `DASHBOARD_PASSWORD`, falling back to `UC_DASHBOARD_TOKEN` as before). It signs
   in with the existing `ucs1.…` session and receives the existing short-lived
   `ugw1.…` Gateway capability from `POST /dashboard/api/auth/gateway-token`.
   Its principal is `owner:<username>` with all permissions; it is the
   break-glass/initial administrator and cannot be created, edited or assigned
   through the directory API.
2. **Directory user** — a persisted local account managed under
   `enterprise_users`. Passwords are PBKDF2-HMAC-SHA256 hashes with per-user salt
   and 310,000 iterations (the iteration count is embedded in the hash and
   bounded on verification). Sessions are HMAC-SHA256 tokens with prefix
   `uce1.`, domain-separated from legacy sessions and Gateway capabilities. The
   payload binds `sub`, `session_version`, `iat`, `exp` and a random `jti`.
   A directory session is **REST-only**: login returns
   `gateway_access_token: null`, `/auth/gateway-token` refuses it with
   `gateway_capability_owner_only`, and the browser does not refresh a Gateway
   capability or start gRPC-Web transports for it.

Password policy for directory accounts: 12–256 characters, at least three of
lowercase / uppercase / digits / symbols, not containing the username. Creating a
user or resetting a password without an explicit value generates a strong random
temporary password returned exactly once in that response. Such generated
credentials set `must_change_password` on the user record; explicit passwords
chosen by an administrator are not marked temporary. Login responses and
`/enterprise/me` expose the flag plus `temporary_password_expires_at`. Generated
credentials expire **72 hours** by default (`UC_TEMPORARY_PASSWORD_TTL_SECONDS`,
clamped 5 minutes–90 days). An expired temporary credential is rejected by
login, and an already-issued forced-change session also becomes invalid at its
deadline. An administrator reset generates a fresh credential and deadline;
changing the password, or an explicitly chosen admin reset, clears both. While
the flag is set the access guard permits only
identity lookup, self-service password rotation, auth status and logout; every
other API (including every governance, task and knowledge route) fails closed
with `403 password_change_required` and an `auth.password_change.required`
audit event. A successful self rotation returns a fresh generation-bound
session with the flag cleared; the old temporary credential and old tokens are
immediately invalid. Password hashes,
plaintext passwords and bearer tokens are never returned by user/audit reads.
The existing per-client login failure limiter applies to owner and directory
attempts alike, with the same generic `Invalid username or password` failure.

Every directory token carries the user's `session_version` generation **and** a
random `jti`. Each successful login (and self-service password rotation) also
stores a durable session record under `enterprise_sessions` containing the jti,
subject, generation, issue/expiry times and a bounded, control-character-free
User-Agent / client-host label. Verification requires signature, unexpired TTL,
active account, matching generation **and** the registered live session record;
a missing record is invalid, so revoked tokens cannot be replayed. Tokens also
expire at `DASHBOARD_SESSION_TTL_SECONDS` (clamped 5 minutes–7 days, default 12
hours), and the signing key is bound to the environment password so rotating it
invalidates all sessions.

Changing a password, resetting it, revoking all sessions, or disabling an
account increments the generation and removes that user's registered sessions;
every earlier token fails immediately. Re-enabling an account does not revive
old tokens. Role edits take effect on the next request because effective grants
are resolved from the current directory record on each verification.
`POST /dashboard/api/auth/logout` for a `uce1.…` token deletes **only that**
session record, so another browser/device remains signed in; the generation is
not bumped. Individual session revocation is also available to administrators,
and to a user for their own other devices. Expired or generation-stale records
are pruned during login/listing. Each account keeps at most **50** active
registered sessions: further logins evict the oldest-expiring rows (never the
new login), while logout frees a slot. Listing is newest-expiring first with an
opaque `expires_at:id` cursor and bounded pages; the access UI loads all
pages on demand instead of hiding sessions beyond the first 100. Owner/static
logout keeps using the existing revocation store. Existing directory tokens
issued before the session registry was introduced are not accepted after
upgrade and require a fresh login.

> Boundary: Gateway gRPC-Web still authenticates the shared Gateway capability,
> not per-user RBAC claims. Directory users therefore cannot operate gRPC-only
> panels or Gateway mutations; the owner/environment account and service clients
> remain the supported Gateway path. This is an explicit least-privilege boundary,
> not a UI omission.

## 3. RBAC model

### 3.1 Permission catalog (16)

| Domain | Permissions |
| --- | --- |
| Workspace | `dashboard.read` (baseline UI visibility) |
| Tasks | `tasks.read`, `tasks.manage` |
| Governance | `governance.read`, `governance.manage` |
| Runtime data | `runtime.read`, `runtime.manage` |
| Realtime | `realtime.read`, `realtime.use` |
| Knowledge | `knowledge.read`, `knowledge.write`, `knowledge.review`, `knowledge.publish` |
| Access | `access.read`, `access.manage` |
| Audit | `audit.read` |

Only the four `knowledge.*` permissions (plus the non-sensitive `dashboard.read`
baseline) can be project-scoped. All operational permissions require a global
`projects: ["*"]` binding; assigning a role with system-level permissions to a
project-only scope is rejected. Knowledge permissions in a scoped binding apply
only to the listed project ids. Effective permissions are the union of role
permissions across bindings, with each binding carrying its own scope.

### 3.2 Built-in roles

| Role id | Intent | Permissions |
| --- | --- | --- |
| `owner` | Reserved environment owner; shown in the catalog but never assignable | all 16 |
| `enterprise_admin` | Delegated administrator; can manage all directory users and custom roles, but cannot impersonate the owner | all 16 |
| `knowledge_manager` | Curate, review and publish knowledge; scoped to projects when the edge role is global | `dashboard.read`, `knowledge.read/write/review/publish` |
| `knowledge_author` | Draft and submit only; cannot approve or publish; usually bound to one project | `dashboard.read`, `knowledge.read`, `knowledge.write` |
| `operator` | Run and observe operational surfaces, no access or audit administration | tasks, governance, runtime, realtime, `knowledge.read` |
| `auditor` | Read-only across operations, knowledge, access configuration and audit | corresponding `*.read` permissions |
| `viewer` | Minimal read-only member | `dashboard.read`, `tasks.read`, `realtime.read`, `knowledge.read` |

Built-in roles are immutable. Custom roles are persisted records with a whitelist
of known permission codes. They cannot be deleted while assigned to any user.

### 3.3 Authorization and anti-escalation rules

* Authentication is fail-closed and precedes authorization. Directory-user API
  access is **default-deny**: `resolve_route_policy(method, path)` must explicitly
  map a route to required global permission(s); unknown routes receive `403`.
  A pending generated-password rotation is checked before the route policy:
  only `GET /enterprise/me`, `POST /enterprise/access/me/password`,
  `GET /auth/status`, and `POST /auth/logout` are reachable until the user
  chooses a new password.
  The new `/dashboard/api/enterprise/...` routes are deferred to their handlers,
  which perform object-level and project-scoped checks in the service layer.
  Owner/static credentials keep their pre-existing historical access.
* Every denied route or service check appends an `outcome: "denied"` audit event
  with actor, action, required permission and project where applicable.
* A delegated administrator may only grant permissions/scopes they themselves
  hold. They cannot create or edit a role beyond their authority, assign a role
  beyond it, or manage a target account whose effective grants exceed their own.
  Creating/editing a role revalidates both the existing and requested permission
  sets.
* A managed user cannot deactivate themselves, change their own role bindings,
  or reset their own password through the admin reset path (a self-service
  current+new password path is provided instead). The owner role is reserved.
* Review separation of duty: even a user holding both `knowledge.write` and
  `knowledge.review` cannot approve or reject a revision they authored
  (`self_review_forbidden`); only the explicit environment owner is the
  break-glass reviewer. Only the author (or owner) may withdraw a submitted
  review. Rejections require a review note.

### 3.4 Route coverage

`enterprise/route_policy.py` maps existing Dashboard and governance routes to
global permissions, for example: tasks read/manage; health/workers/scheduler to
`dashboard.read`; approvals/attention/cases/proactive/triggers reads to
`governance.read` and writes to `governance.manage`; repository/file reads to
`runtime.read`; inference reconciliation to `runtime.manage`; realtime overview
to `realtime.read` and decisions to `realtime.use`; legacy `/dashboard/api/knowledge`
to `knowledge.read`; SSE stream/ticket require both `dashboard.read` and
`tasks.read`. `/dashboard/api/auth/login|status|gateway-token|logout` are
explicitly session endpoints; the Gateway-token handler itself rejects managed
sessions. A test enumerates every registered FastAPI route and fails if a new
route is left unmapped.

## 4. Durable data model

All records use the existing `RuntimeState` (PostgreSQL via `UC_DATABASE_URL` in
clusters, SQLite fallback). No second database and no schema migration were added.
Namespaces:

| Namespace | Key | Content |
| --- | --- | --- |
| `enterprise_users` | canonical lowercase username | display/email, PBKDF2 hash, active flag, role bindings (`role_id`, `projects`), `session_version`, timestamps, last login |
| `enterprise_roles` | `custom_<slug>_<hex>` | custom role name/description/permission whitelist and provenance |
| `enterprise_sessions` | `<username>:<jti>` | live registered directory sessions (issue/expiry epoch, generation, sanitized device/source metadata) |
| `enterprise_audit` | inverted-microsecond key + random id | append-only governance events, newest first under the existing ascending keyset query |
| `enterprise_knowledge_entries` | `kb_<12 hex>` | one atomic knowledge entry including its bounded revision map |

Runtime mutation uses `RuntimeState.mutate`, which locks/CAS-guards one record.
`RuntimeState.delete` is the counterpart for exact namespace/key deletion with
optional `expected_version` and a predicate `guard` evaluated on the locked
row (SQLite `BEGIN IMMEDIATE`, PostgreSQL row lock). Custom-role deletion and
unpublished-draft deletion physically remove rows; session logout, per-device
revocation and expired-session pruning use it too. Knowledge draft deletion
re-checks publication/archive/review state **inside** that guard, so a
concurrent publish/archive transition raises `delete_published_forbidden`
instead of deleting published knowledge. Delegated access mutations and role
deletion re-check target coverage inside their serialized mutations so a
concurrently promoted target cannot be taken over from a stale snapshot.
Legacy tombstones remain readable as absent for migration tolerance.
`RuntimeState.transaction()` groups multiple locked mutations, deletes and
audit inserts into one commit (`AuditLog.append_in(tx, …)`); on SQLite nested
helpers reuse the same connection without committing early, and on PostgreSQL
reads that must observe the transaction's own writes use `RuntimeTransaction`.
Access administration, self password rotation, session login/logout/revocation,
role CRUD and every knowledge mutation now commit their resource changes,
session deletions/creation and compliance audit row together. If the audit row
or any related write fails, all of them roll back; a directory login never
leaves a usable session after an audit failure.
Knowledge revisions live inside the entry record so status transition, revision
creation, review metadata, publishing pointer and denormalised summary update in
one transaction. The record is bounded by content limits (title 200, summary 600,
content 50,000 characters, ≤20 tags, ≤100 revisions). Inputs reject unknown JSON
fields and request bodies above 384 KiB before parsing. All service operations
run off the ASGI event loop via `asyncio.to_thread`.

Audit records contain a random `aud_…` id, UTC timestamp, actor id, action,
outcome, resource type/id, optional project and redacted bounded details. Keys
embed `10^17 − time_ns/1000`, so ascending key scans yield newest-first pages.
The API exposes no update/delete. Details whose keys look like password / secret
/ token / hash / authorization / cookie are replaced with `[redacted]`, strings
are capped and nested values are depth-limited. Audit reads support keyset cursor
pagination, actor/outcome/action/resource/project filters and a bounded scan
window; reaching the window returns `truncated_scan` rather than pretending the
sample is complete.

## 5. Curated knowledge-base lifecycle

Curated knowledge (human-authored runbooks, checklists, policies) is separate from
attempt-derived evidence claims. The evidence-first gate stays authoritative for
claims; curated entries only enter prompts after explicit publication.

```
             edit (same revision)             submit               approve
draft / rejected ──────────────▶ draft ─────────────▶ in_review ─────────▶ approved
   ▲                                ▲                     │ reject             │ publish
   └──────────── edit ──────────────┘                     ▼                    ▼
   ┌───────────────────── rejected ◀──────────────────────┘               published
   │                                                                            │ edit
   │                                                                            ▼
   │                                                               new draft revision
   │                                                         (published vN stays live)
   └──────────────────────────── archive ◀── published ──▶ restore (last published)
                                  │
                                  ▼
                               archived (retrieval excludes; pending work cancelled)
```

* Creation produces revision 1 as `draft`, visible only to users with working
  capabilities (`knowledge.write|review|publish`) on that project; read-only
  viewers get `404` for drafts and only the currently published revision.
* Editing a `draft` or `rejected` revision updates it in place and resets review
  metadata to draft. Editing a published entry creates a new draft revision.
  **The previously published revision stays live for readers and retrieval until
  the new revision is approved and published.** Submitted/approved revisions are
  locked against edits.
* Each revision records author/updater, timestamps, change note, submit metadata,
  reviewer decision/note, publish/retire/restore metadata. Optimistic concurrency
  uses `expected_version` against the working revision pointer; stale writes get
  `409 revision_conflict`.
* Publishing an approved revision marks the prior published revision
  `superseded` and moves `published_version`. Archiving requires a published
  entry and a reason, marks the live revision `retracted`, cancels newer
  unapproved working revisions, clears `published_version`, sets `archived_at`
  and removes the entry from all retrieval. While archived, read-only users
  receive `knowledge_entry_not_found` for the entry, history list and every
  revision id; working roles retain history for restore/audit. Restoring returns the retracted
  revision to `published`, rewinds the working pointer to it and leaves older
  cancelled revisions in history; a subsequent edit allocates `max_version + 1`
  so history is never overwritten. Archived entries cannot be edited or
  submitted. Only never-published drafts/rejected entries can be permanently
  deleted; pending-review drafts must be withdrawn first.
* List/detail/revision reads and search filter by effective knowledge grants.
  A project-scoped role never lists, searches or fetches another project's
  entries even by direct id. Admin mutations add durable audit rows; rejected
  and denied attempts record outcome `denied`.

### 5.1 Published retrieval and worker context

`GET /knowledge/search` is a deterministic lexical retrieval face over currently
published revisions (title, summary, tags, body; Unicode words + CJK character
tokens), scoped to readable projects and capped at 50 hits. It returns a bounded
snippet, score, project and version — never drafts or archived records. This is
not a vector index; existing hybrid search/Qdrant infrastructure is unchanged.

The runtime consumption hook is `curated_knowledge_context_items(...)` in
`enterprise/knowledge.py`, called by `Worker._knowledge_context_items`. For each
subtask it requires the exact non-empty `subtask.project_id`, builds a query from
description/user request/expected output, and reads only revisions whose status
is `published` with an active publication for that same project. It packs up to
three `Tier.EVIDENCE` `ContextItem`s with `source="enterprise-kb"`,
`trust_class="curated_knowledge"`, `verified=False` and per-item/per-budget caps
using the existing retrieval token budget (`UC_KNOWLEDGE_RETRIEVAL_BUDGET_TOKENS`,
default 500). Summary metadata is counts/tokens only. The hook is best-effort and
never fails a task. Set `UC_ENTERPRISE_KB_CONTEXT=0` to disable it; it is enabled
by default so published runbooks are actually used. Graph evidence claim
injection still independently depends on `UC_KNOWLEDGE_STAGE` ≥ `graph`. A
project with no id receives no curated knowledge.

## 6. API surface (`/dashboard/api/enterprise`)

All routes use the existing Dashboard Bearer gate; responses are `no-store` and
structured errors `{error:{code,message,...}}`.

| Route | Permission / rule |
| --- | --- |
| `GET /me` | any authenticated principal; returns roles, global/scoped effective grants and auth mode |
| `GET /access/overview` | `access.read` |
| `GET /access/users`, `GET /access/users/{username}` | `access.read`; search/status/keyset pagination |
| `POST /access/users` | `access.manage`; validates policy, role coverage, returns one-time temp password only when generated |
| `PATCH /access/users/{username}` | `access.manage`; target coverage, no self-deactivate/self-role-edit, bumps generation when activating/deactivating |
| `POST /access/users/{username}/reset-password` | `access.manage`; not self; optional supplied password or generated one-time temp; bumps generation |
| `POST /access/users/{username}/revoke-sessions` | `access.manage` for other accounts; self-revocation allowed; bumps generation |
| `POST /access/me/password` | self only; verifies current password, hashes new password, bumps generation, clears `must_change_password`, returns replacement session |
| `GET /access/sessions` | `access.read`; newest-expiring live session registry with optional `username` filter and current-device marker |
| `DELETE /access/sessions/{session_id}` | self for own devices, otherwise `access.manage` within actor authority; removes one session only |
| `GET /access/roles` | `access.read`; built-in + custom roles, assignments, permission catalog |
| `POST/PATCH/DELETE /access/roles[/{role_id}]` | `access.manage`; custom only for edit/delete; anti-escalation; delete refused while assigned |
| `GET /access/audit` | `audit.read`; filterable newest-first keyset pages, redacted details |
| `GET /knowledge/overview` | any effective `knowledge.read`; counts only visible to caller |
| `GET/POST /knowledge/entries` | read scoped to granted projects; create requires `knowledge.write` on target project |
| `GET/PATCH/DELETE /knowledge/entries/{id}` | object reads scoped; update/delete require `knowledge.write` on entry project and valid workflow state |
| `POST /knowledge/entries/{id}/submit|withdraw` | `knowledge.write` on project; withdraw author/owner only |
| `POST /knowledge/entries/{id}/review` | `knowledge.review` on project; independent reviewer, reject note required |
| `POST /knowledge/entries/{id}/publish|archive|restore` | `knowledge.publish` on project; lifecycle rules above |
| `GET /knowledge/entries/{id}/revisions[/{version}]` | `knowledge.read` on project; unpublished revisions only for working-capability roles |
| `GET /knowledge/search` | `knowledge.read` within granted project(s); published-only lexical retrieval |

## 7. Dashboard UI

The authenticated Dashboard now has an `企业治理` view (`#/dashboard/enterprise`,
numeric/locale-independent shortcut `G`) rendered full width without the
operational command/advisor rails. It shows the current principal, effective
permission count and an explicit REST-only RBAC notice for directory sessions.

* **权限管控** tab: statistics (including active registered sessions); searchable/filterable user directory; create/edit
  user editor with per-role project scopes (system-level roles locked to `*`);
  one-time temporary password panel with copy/close; reset password; revoke
  all sessions; an **Active sessions** table showing user, truncated/sanitized
  User-Agent, source IP, issue and expiry times, current-browser marker and
  single-device revoke for own/administrator sessions; built-in/custom role cards; custom role editor with permission
  checkboxes disabled when the current actor does not hold them; delete with
  second-click confirmation; audit table with result filter/pagination.
* **知识库管理** tab: status statistics, retrieval lab, project/status/text
  filters, paginated entry list, create/edit Markdown-or-plain-text editor,
  lifecycle actions (submit, approve/reject with notes, withdraw, publish,
  archive with reason, restore, delete draft), read-only historical revision
  preview, **line-level revision diff** (bounded LCS with added/removed counts,
  old/new line numbers, collapsed unchanged runs and a large-document fallback
  that trims common prefix/suffix, shows at most 200 old + 200 new changed lines
  and reports the omitted count; stale preview requests are aborted),
  and reviewer duties/SOD guidance. All content is rendered as text in
  a `<pre>` block; no `dangerouslySetInnerHTML`.
* **Focus and scroll ergonomics**: opening a user or role editor scrolls it into
  view and moves focus to the first editable field (Escape closes); one-time
  password notices receive focus and scroll into the viewport; selecting an entry
  or previewing a revision brings the detail/editor pane into view on narrow
  layouts and after history navigation. Reduced-motion preference selects
  instant rather than smooth scrolling.
* **Temporary-credential onboarding**: directory users created/reset with a
  generated password land on a forced `PASSWORD CHANGE REQUIRED` form with the
  temporary-password field auto-focused, no close/cancel action and no
  governance tabs or data requests. The form shows the local deadline and
  explains that an expired temporary password requires an administrator to
  reissue it. Logging in from the ordinary `#/dashboard` root automatically
  routes a generated-credential session to `#/dashboard/enterprise` (via
  `FORCED_PASSWORD_ROUTE_HASH` in `useAuth`) before rendering the dashboard;
  the login response also parses the absolute temporary deadline, which
  `authStorage` persists under `uc_temporary_password_expires_at` for
  `uce1.…` sessions. `useAuth` caps its effective session deadline at the
  earlier of token and temporary expiry, so the active page logs out on time
  and a reload honors the temporary deadline even though the signed token
  itself lives longer. Rotation clears that stored deadline. The form explains the server-side API gate;
  on success it stores the rotated bearer, publishes the same-tab
  `notifyAuthSessionUpdated` event, clears the local forced flag and reveals
  the user's authorized tabs. The dashboard reset effect includes `sessionKey`
  in its readiness dependencies so bearer rotation resumes loading instead of
  stalling on the loader. One-time password notices now instruct the operator
  that the user must rotate at first login.
* Directory-user sessions hide controls they cannot use based on effective
  capabilities and the server remains authoritative. The browser stops all
  Gateway capability refresh and gRPC hook wiring for `uce1.…` tokens.
* Styling (`enterpriseConsole.css`) is scoped under `.terminal-app .ent-governance`
  with dark/light token sets, visible focus rings, responsive single-column
  collapse ≤1180 px for the knowledge workspace, stacked hero/forms ≤1020/760 px,
  2-column mobile stats, 16 px mobile inputs and reduced-motion shutdown.

## 8. Deployment, rollout and operations

* No new service or schema migration: existing `RuntimeState` handles storage in
  SQLite or PostgreSQL. New namespaces are created on first write; instantiate
  the Dashboard with the normal environment authentication variables.
* Recommended rollout: keep the owner as break-glass; create a named
  `enterprise_admin`, verify owner login/audit, then add authors and reviewers
  bound to projects. Authors draft/submit, a different reviewer approves, a
  publisher releases. Confirm the search/context path before disabling legacy
  direct sharing arrangements. Start with project-scoped `knowledge_author`
  and `knowledge_manager` bindings.
* Operational knobs: existing `DASHBOARD_USERNAME`, `DASHBOARD_PASSWORD`,
  `DASHBOARD_SESSION_SECRET`, `DASHBOARD_SESSION_TTL_SECONDS`, `UC_DATABASE_URL`,
  `UC_RUNTIME_STATE_DIR`, `UC_KNOWLEDGE_RETRIEVAL_BUDGET_TOKENS`,
  `UC_TEMPORARY_PASSWORD_TTL_SECONDS` (default 259200 = 72h); new
  `UC_ENTERPRISE_KB_CONTEXT=0` to opt out of curated KB prompt injection.
  Rotating the environment password invalidates owner and directory sessions;
  deleting a user is intentionally replaced by deactivation for audit history.
* Backups/HA: users, roles, audit and KB entries live in the same database as the
  rest of RuntimeState and follow its backup/HA model. `session_version` is
  plus the per-session registry are checked in shared storage on every request,
  so disabling a user/revoking sessions works across Dashboard processes.
* Known boundaries (intentional): no external IdP/SAML/OIDC/MFA, no per-user
  Gateway gRPC capability, no WORM/HSM guarantee against a database
  superuser, no full-text/vector enterprise search ranking yet, and login failure
  limiter remains bounded in-process per client address. Enterprise resource,
  session and audit mutations are atomic as described above; request-scoped
  actor authority remains at the request-start snapshot until the next
  verification. These are documented so
  the implemented control plane is not mistaken for a complete IAM suite.

## 9. Verification

* `tests/python/test_enterprise_access.py` — password hashing/policy, users,
  temporary credentials, role CRUD, scoped grants, anti-escalation, generation
  invalidation, per-device session registry/revocation/pruning, self-service and
  audit redaction/pagination. `tests/python/test_runtime_state.py` covers the
  version-guarded exact delete primitive.
* `tests/python/test_enterprise_knowledge.py` — full lifecycle, four-eyes review,
  optimistic concurrency, live published revision while draft is reviewed,
  archive/restore pointer semantics, project isolation, search and worker
  context budget/exclusions.
* `tests/python/test_dashboard_enterprise_api.py` — real ASGI HTTP login,
  owner/RBAC session differences, route 401/403/404/409/413/400 behavior,
  logout/gateway refusal, KB workflow through the API, one-time secrets.
* `tests/python/test_enterprise_route_policy.py` — exact mappings and route-table
  coverage audit.
* `dashboard/tests/enterpriseConsole.test.mjs` — managed-session browser storage,
  REST-only transport guards, API client/Bearer header, session-management and
  revision-diff pure logic, focus hooks, panel actions, theme,
  focus, responsive and reduced-motion source guards.
