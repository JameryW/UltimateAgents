import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseLoginResponse } from "../src/lib/authLogin.ts";
import { compactDiffLines, diffLines, isDiffGap } from "../src/lib/enterpriseDiff.ts";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const panel = read("../src/components/panels/EnterpriseGovernancePanel.tsx");
const accessPanel = read("../src/components/panels/EnterpriseAccessPanel.tsx");
const knowledgePanel = read("../src/components/panels/EnterpriseKnowledgePanel.tsx");
const api = read("../src/lib/enterpriseApi.ts");
const css = read("../src/styles/enterpriseConsole.css");
const app = read("../src/App.tsx");
const useAuth = read("../src/hooks/useAuth.ts");
const storage = read("../src/lib/authStorage.ts");
const terminal = read("../src/components/terminal/TerminalDashboard.tsx");
const view = read("../src/lib/terminalView.ts");

function browserWithSession(token) {
  const map = new Map([["uc_dashboard_token", token]]);
  globalThis.localStorage = {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
  return map;
}

function sessionToken(prefix, payload) {
  return `${prefix}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.not-checked-by-client`;
}

test("managed and owner dashboard sessions get distinct browser capability behavior", async () => {
  const authStorage = await import("../src/lib/authStorage.ts");
  const now = Math.floor(Date.now() / 1000);
  const managedToken = sessionToken("uce1", { v: 1, sub: "alice", ver: 1, iat: now, exp: now + 3600 });
  assert.equal(authStorage.isDirectorySessionToken(managedToken), true);
  assert.equal(authStorage.isDirectorySessionToken("ucs1.abc.def"), false);
  assert.deepEqual(authStorage.readStoredSessionMetadata(managedToken), {
    expiresAtMs: (now + 3600) * 1000,
    username: "alice",
  });
  const managed = browserWithSession(managedToken);
  authStorage.storeSession(managedToken, "", (now + 3600) * 1000, null);
  assert.equal(authStorage.getStoredToken(), managedToken);
  assert.equal(authStorage.getGatewayToken(), null, "directory sessions never expose a Gateway bearer");
  managed.set("uc_gateway_token", "should-not-leak");
  assert.equal(authStorage.getGatewayToken(), null);
  const expired = sessionToken("uce1", { v: 1, sub: "alice", ver: 1, iat: now - 4000, exp: now - 400 });
  const expiredStore = browserWithSession(expired);
  expiredStore.set("uc_session_expires_at", String((now - 400) * 1000));
  assert.equal(authStorage.getStoredToken(), null, "expired directory sessions are cleared");
  assert.equal(expiredStore.size, 0);

  const ownerToken = sessionToken("ucs1", { v: 1, sub: "admin", iat: now, exp: now + 3600 });
  browserWithSession(ownerToken);
  authStorage.storeSession(ownerToken, "ugw1.gateway.signature", (now + 3600) * 1000, (now + 900) * 1000);
  assert.equal(authStorage.isDirectorySessionToken(ownerToken), false);
  assert.equal(authStorage.getGatewayToken(), "ugw1.gateway.signature");
});

test("login response parser accepts a REST-only RBAC session with no Gateway capability", () => {
  const now = 1_800_000_000;
  const outcome = parseLoginResponse(
    {
      authenticated: true,
      username: "alice",
      display_name: "Alice",
      access_token: "uce1.header.signature",
      token_type: "bearer",
      expires_in: 3600,
      expires_at: now + 3600,
      gateway_access_token: null,
      auth_mode: "rbac",
    },
    200,
  );
  assert.equal(outcome.ok, true);
  assert.equal(outcome.session.accessToken, "uce1.header.signature");
  assert.equal(outcome.session.gatewayAccessToken, "");
  assert.equal(outcome.session.username, "alice");
  assert.equal(outcome.session.expiresAt, now + 3600);
});

test("directory-user sessions stay REST-only and never start Gateway transports or refresh", () => {
  assert.match(storage, /token\.startsWith\("ucs1\."\) \|\| token\.startsWith\("uce1\."\)/);
  assert.match(storage, /export function isDirectorySessionToken/);
  assert.match(storage, /if \(isDirectorySessionToken\(sessionToken\)\) return null;/);
  assert.match(useAuth, /gatewayCapable: boolean;/);
  assert.match(useAuth, /if \(isDirectorySessionToken\(token\)\) return;/);
  assert.match(useAuth, /gatewayCapable: token === null \|\| Boolean\(getGatewayToken\(\)\)/);
  assert.match(app, /const gatewayEnabled = auth\.isAuthenticated && auth\.gatewayCapable;/);
  assert.equal((app.match(/enabled: gatewayEnabled/g) ?? []).length, 2);
  assert.match(app, /if \(!visibleTaskId \|\| !gatewayEnabled\) return;/);
  assert.match(app, /if \(!gatewayEnabled\) \{[\s\S]*?setLastUpdate\(new Date\(\)\.toISOString\(\)\);\s+return;/);
  assert.match(app, /dashboard\.fetchInitial\(gatewayEnabled \? \{/);
});

test("the enterprise dashboard view is registered, deep-linkable and rendered full width", () => {
  assert.match(view, /\| "enterprise"/);
  assert.match(view, /"overview",\s+"enterprise",/);
  assert.match(view, /g: "enterprise"/);
  assert.match(terminal, /import \{ EnterpriseGovernancePanel \} from "@\/components\/panels\/EnterpriseGovernancePanel";/);
  assert.match(terminal, /id: "enterprise", label: "企业治理", meta: "GOVERNANCE", key: "G", icon: "⬢"/);
  assert.match(terminal, /\{view === "enterprise" && <EnterpriseGovernancePanel \/>\}/);
  assert.match(terminal, /\$\{view === "enterprise" \? "ent-mode" : ""\}/);
  assert.match(terminal, /\{view !== "overview" && view !== "enterprise" && \(/);
  assert.match(terminal, /\{view !== "overview" && view !== "realtime" && view !== "enterprise" && <AdvisorRail/);
  assert.match(css, /\.terminal-app\.ent-mode \.terminal-workspace \{\s+grid-template-columns: minmax\(0, 1fr\);/);
});

test("enterprise panel exposes both governed tabs and labels RBAC sessions honestly", () => {
  assert.match(panel, /enterpriseApi\s*\.me\(controller\.signal\)/);
  assert.match(panel, /useState<EnterpriseTab \| null>\(null\)/);
  assert.match(panel, /const canAccess = owner \|\| permissions\.has\("access\.read"\);/);
  assert.match(panel, /permission\.startsWith\("knowledge\."\)/);
  assert.match(panel, /role="tablist"/);
  assert.match(panel, /role="tab"/);
  assert.match(panel, /role="tabpanel"/);
  assert.match(panel, /aria-selected=\{activeTab === tab\.id\}/);
  assert.match(panel, /if \(event\.key === "ArrowRight"\)/);
  assert.match(panel, /if \(event\.key === "ArrowLeft"\)/);
  assert.match(panel, /me\.auth_mode === "rbac" \?/);
  assert.match(panel, /不持有共享 Gateway capability/);
  assert.match(panel, /<EnterpriseAccessPanel me=\{me\} \/>/);
  assert.match(panel, /<EnterpriseKnowledgePanel me=\{me\} \/>/);
  assert.match(panel, /当前账户没有企业治理权限/);
  assert.match(panel, /enterpriseApi\.changeOwnPassword/);
  assert.match(panel, /storeSession\(\s*rotated\.access_token,\s*"",\s*rotated\.expires_at \* 1000,\s*null,?\s*\)/);
  assert.match(panel, /两次输入的新密码不一致/);
  assert.doesNotMatch(panel, /dangerouslySetInnerHTML/);
});

test("access panel implements real user, role and audit management with capability gating", () => {
  for (const call of [
    "enterpriseApi.accessOverview",
    "enterpriseApi.listRoles",
    "enterpriseApi.listUsers",
    "enterpriseApi.listSessions",
    "enterpriseApi.listAudit",
    "enterpriseApi.createUser",
    "enterpriseApi.updateUser",
    "enterpriseApi.resetPassword",
    "enterpriseApi.revokeSessions",
    "enterpriseApi.revokeSession",
    "enterpriseApi.createRole",
    "enterpriseApi.updateRole",
    "enterpriseApi.deleteRole",
  ]) {
    assert.match(accessPanel, new RegExp(call.replace(".", "\\.")), `access panel must call ${call}`);
  }
  assert.match(accessPanel, /const canManage = owner \|\| permissions\.has\("access\.manage"\);/);
  assert.match(accessPanel, /const canAudit = owner \|\| permissions\.has\("audit\.read"\);/);
  assert.match(accessPanel, /\{canManage \? <button type="button" className="ent-btn ent-btn-primary ent-btn-small" onClick=\{openCreateUser\}>＋ 新建用户<\/button> : null\}/);
  assert.match(accessPanel, /title=\{!owner && !permissions\.has\(permission\.code\) \? "你的身份不持有此权限，不能将其授出" : undefined\}/);
  assert.match(accessPanel, /仅为 <b>@\{secret\.username\}<\/b> 显示这一次/);
  assert.ok(accessPanel.includes("一次性初始密码"));
  assert.match(accessPanel, /再次点击确认删除/);
  assert.match(accessPanel, /const isSelf = userDraft\.mode === "edit" && userDraft\.username === principal\.username;/);
  assert.match(accessPanel, /isSelf \? \{\} : \{ active: userDraft\.active, bindings \}/);
  assert.match(accessPanel, /id="ent-sessions-title"/);
  assert.match(accessPanel, /每个目录登录都会注册独立会话；退出只撤销当前设备/);
  assert.match(accessPanel, /const canRevoke = \(canManage \|\| session\.self\) && !session\.current;/);
  assert.match(accessPanel, /enterpriseApi\.revokeSession\(session\.id\)/);
  assert.match(accessPanel, /session\.user_agent \|\| "未知设备"/);
  assert.match(accessPanel, /const userEditorRef = useRef<HTMLFormElement>\(null\);/);
  assert.match(accessPanel, /editor\.scrollIntoView\(\{ behavior: reduced \? "auto" : "smooth", block: "nearest" \}\)/);
  assert.match(accessPanel, /editor\.querySelector<HTMLInputElement>\("input:not\(\[disabled\]\)"\)\?\.focus\(\{ preventScroll: true \}\)/);
  assert.match(accessPanel, /secretRef\.current\?\.focus\(\{ preventScroll: true \}\)/);
  assert.match(accessPanel, /if \(event\.key === "Escape"\) setUserDraft\(null\)/);
  assert.match(accessPanel, /if \(event\.key === "Escape"\) setRoleDraft\(null\)/);
  assert.doesNotMatch(accessPanel, /dangerouslySetInnerHTML|innerHTML\s*=/);
});

test("knowledge panel implements authoring, independent review, publishing, archive/restore and retrieval", () => {
  for (const call of [
    "enterpriseApi.knowledgeOverview",
    "enterpriseApi.listEntries",
    "enterpriseApi.getEntry",
    "enterpriseApi.createEntry",
    "enterpriseApi.updateEntry",
    "enterpriseApi.deleteEntry",
    "enterpriseApi.submitEntry",
    "enterpriseApi.withdrawEntry",
    "enterpriseApi.reviewEntry",
    "enterpriseApi.publishEntry",
    "enterpriseApi.archiveEntry",
    "enterpriseApi.restoreEntry",
    "enterpriseApi.listRevisions",
    "enterpriseApi.getRevision",
    "enterpriseApi.searchKnowledge",
  ]) {
    assert.match(knowledgePanel, new RegExp(call.replace(".", "\\.")), `knowledge panel must call ${call}`);
  }
  assert.match(knowledgePanel, /workingStatus !== "in_review" && workingStatus !== "approved"/);
  assert.match(knowledgePanel, /generation|detailCaps/);
  assert.match(knowledgePanel, /职责分离：你不能评审自己提交的修订/);
  assert.match(knowledgePanel, /保存将创建一个新草稿修订；线上 <b>v\{detail\.entry\.published_version\}<\/b>/);
  assert.match(knowledgePanel, /草稿、评审中与已归档内容不会出现。/);
  assert.match(knowledgePanel, /删除未发布草稿/);
  assert.match(knowledgePanel, /恢复上次发布版本/);
  assert.ok(knowledgePanel.includes("提交 v${detail.entry.working_revision} 评审"));
  assert.match(knowledgePanel, /aria-live="polite"/);
  assert.doesNotMatch(knowledgePanel, /dangerouslySetInnerHTML|innerHTML\s*=/);
  // The editor renders knowledge as text inside <pre>, never as executable HTML.
  assert.match(knowledgePanel, /<pre className="ent-document-body">\{displayRevision\?\.content\}<\/pre>/);
});

test("typed enterprise API uses Bearer headers, encodes ids and bounds error details", () => {
  assert.match(api, /export const ENTERPRISE_API_BASE = "\/dashboard\/api\/enterprise";/);
  assert.match(api, /headers\.set\("Authorization", `Bearer \$\{token\}`\)/);
  assert.match(api, /cache: "no-store",\s+signal,/);
  assert.match(api, /export class EnterpriseApiError extends Error/);
  assert.match(api, /readonly requiredPermission\?: string;/);
  assert.match(api, /encodeURIComponent\(username\)/);
  assert.match(api, /encodeURIComponent\(entryId\)/);
  assert.match(api, /listSessions: \(params = \{\}, signal\) =>/);
  assert.match(api, /revokeSession: \(sessionId\) =>[\s\S]*?method: "DELETE"/);
  assert.doesNotMatch(api, /[?&]token=|token=\$\{|access_token=/);
  assert.match(api, /export function splitTags/);
  assert.match(api, /slice\(0, 20\)/);
  for (const method of ["PATCH", "DELETE"]) {
    assert.match(
      api,
      method === "PATCH" ? /json\("PATCH"/ : /method: "DELETE"/,
      `mutations should use ${method}`,
    );
  }
});

test("enterprise console styling covers both themes, focus rings, responsive collapse and reduced motion", () => {
  assert.match(css, /\.terminal-app \.ent-governance \{[\s\S]*?--eg-ink: #e9f5f2;[\s\S]*?--eg-mint: #8cefc9;/);
  assert.match(css, /\.terminal-app\[data-theme="light"\] \.ent-governance \{[\s\S]*?--eg-ink: #172d33;[\s\S]*?--eg-mint: #0a7466;/);
  assert.match(css, /\.terminal-app \.ent-governance button:focus-visible,[\s\S]*?outline: 2px solid var\(--eg-mint\);/);
  assert.match(css, /@media \(max-width: 1180px\) \{[\s\S]*?\.terminal-app \.ent-kb-workspace \{ grid-template-columns: minmax\(0, 1fr\); \}/);
  assert.match(css, /@media \(max-width: 1020px\) \{[\s\S]*?\.terminal-app \.ent-hero \{ flex-direction: column; \}[\s\S]*?\.terminal-app \.ent-hero-copy \{ flex: 0 0 auto; width: 100%; \}/);
  assert.match(css, /@media \(max-width: 760px\) \{[\s\S]*?\.terminal-app \.ent-stats \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); gap: 8px; \}/);
  assert.match(css, /@media \(max-width: 760px\) \{[\s\S]*?\.terminal-app \.ent-form-grid,[\s\S]*?\.terminal-app \.ent-form-grid-two \{ grid-template-columns: minmax\(0, 1fr\); \}/);
  assert.match(css, /@media \(max-width: 760px\) \{[\s\S]*?font-size: 16px;/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.terminal-app \.ent-spinner \{ animation: none; \}[\s\S]*?transition: none !important;/);
  assert.match(css, /@keyframes ent-spin/);
  // No broad theme leaks outside the scoped console.
  assert.doesNotMatch(css, /^\.ent-/m);
});

test("revision line diff reports additions/removals with stable line numbers and compact context", () => {
  assert.deepEqual(diffLines("same\nsame", "same\nsame"), {
    lines: [
      { kind: "same", text: "same", oldLine: 1, newLine: 1 },
      { kind: "same", text: "same", oldLine: 2, newLine: 2 },
    ],
    added: 0,
    removed: 0,
    truncated: false,
  });
  const changed = diffLines("alpha\nold line\nomega", "alpha\nnew line\nomega\nextra");
  assert.equal(changed.added, 2);
  assert.equal(changed.removed, 1);
  assert.equal(changed.truncated, false);
  assert.deepEqual(
    changed.lines.map((line) => `${line.kind}:${line.oldLine ?? "-"}:${line.newLine ?? "-"}:${line.text}`),
    [
      "same:1:1:alpha",
      "remove:2:-:old line",
      "add:-:2:new line",
      "same:3:3:omega",
      "add:-:4:extra",
    ],
  );
  assert.equal(diffLines("", "first\nsecond").added, 2);
  assert.equal(diffLines("only\nold", "").removed, 2);
  assert.deepEqual(diffLines("same", "same\n").added, 0, "a trailing newline alone is not a change");

  const longBefore = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n");
  const longAfter = longBefore.replace("line 6", "line six").replace("line 12", "line twelve");
  const compact = compactDiffLines(diffLines(longBefore, longAfter).lines, 2);
  assert.ok(compact.some(isDiffGap));
  assert.ok(compact.some((row) => !isDiffGap(row) && row.kind === "remove" && row.text === "line 6"));
  assert.ok(compact.some((row) => !isDiffGap(row) && row.kind === "add" && row.text === "line six"));
  const gap = compact.find(isDiffGap);
  assert.ok(gap && gap.count >= 1);
  assert.ok(compact.length < diffLines(longBefore, longAfter).lines.length);
});

test("revision diff is bounded for very large documents", () => {
  const before = Array.from({ length: 1000 }, (_, index) => `old ${index}`).join("\n");
  const after = Array.from({ length: 1000 }, (_, index) => `new ${index}`).join("\n");
  const result = diffLines(before, after);
  assert.equal(result.truncated, true);
  assert.equal(result.added, 1000);
  assert.equal(result.removed, 1000);
  assert.equal(result.lines.length, 2000);
  assert.equal(result.lines[0].kind, "remove");
  assert.equal(result.lines.at(-1).kind, "add");
});

test("knowledge panel exposes review diffs and scroll/focus management hooks", () => {
  assert.match(knowledgePanel, /import \{ compactDiffLines, diffLines, isDiffGap \} from "@\/lib\/enterpriseDiff";/);
  assert.match(knowledgePanel, /const revisionComparison = useMemo\(\(\) => \{/);
  assert.match(knowledgePanel, /rows: compactDiffLines\(diff\.lines, 2\)/);
  assert.match(knowledgePanel, /修订差异/);
  assert.match(knowledgePanel, /ent-diff-body/);
  assert.match(knowledgePanel, /row\.kind === "add" \? "\+" : row\.kind === "remove" \? "−" : " "/);
  assert.match(knowledgePanel, /className="ent-card ent-kb-detail-card"[^>]*aria-labelledby="ent-kb-detail-title"|ref=\{detailRef\} className="ent-card ent-kb-detail-card"/);
  assert.match(knowledgePanel, /window\.matchMedia\("\(max-width: 1180px\)"\)/);
  assert.match(knowledgePanel, /input:not\(\[disabled\]\)"\)\?\.focus\(\{ preventScroll: true \}\)/);
  assert.match(css, /\.terminal-app \.ent-diff-line\.is-add \{[\s\S]*?background: color-mix\(in srgb, var\(--eg-mint\) 11%, transparent\);/);
  assert.match(css, /\.terminal-app \.ent-diff-line\.is-remove \{[\s\S]*?background: var\(--eg-danger-bg\);/);
  assert.match(css, /\.terminal-app \.ent-diff-body \{[\s\S]*?max-height: 360px;[\s\S]*?overflow: auto;/);
});
