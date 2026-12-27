import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "./vite-test-server.mjs";

import {
  attentionBadgeLabel,
  beginGuardedRead,
  createReadGuard,
  fetchAttention,
  guardedReadIsCurrent,
  invalidateGuardedReads,
  isOffline,
} from "../src/lib/attentionApi.ts";
import {
  approvalPageIsFull,
  approvalRequestNotice,
  approvalWaitingBadge,
  fetchApprovals,
  requestApproval,
} from "../src/lib/approvalApi.ts";
import {
  EFFECT_STALE_STATUS,
  effectQueueSelection,
  effectsQuery,
} from "../src/lib/effects.ts";
import { appendDecisionPage, decisionRecordedAt } from "../src/lib/decisions.ts";
import { manifestRecordedAt } from "../src/lib/contextManifests.ts";
import { formatReplayDuration } from "../src/lib/replays.ts";

async function withFetch(handler, run) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function wireItem(index) {
  return {
    id: `att-${index}`,
    case_id: `case-${index}`,
    kind: "needs_human",
    summary: "decide",
    since: "2026-01-01T00:00:00Z",
    priority: 1,
  };
}

function wireApproval(overrides = {}) {
  return {
    id: "apr-1",
    tool: "scale_workers",
    requested_by_kind: "agent",
    requested_by_id: "executor",
    state: "pending",
    requested_at: "2026-01-01T00:00:00Z",
    expires_at: "2026-01-01T00:15:00Z",
    ...overrides,
  };
}

test("only transport failures and the governance_unavailable token are offline", () => {
  assert.equal(isOffline({ ok: false, status: 0, error: "Failed to fetch" }), true);
  assert.equal(
    isOffline({ ok: false, status: 503, error: "governance_unavailable" }),
    true,
  );
  assert.equal(
    isOffline({
      ok: false,
      status: 503,
      error: "Dashboard auth is not configured",
    }),
    false,
  );
  assert.equal(isOffline({ ok: false, status: 503, error: "http_503" }), false);
  assert.equal(isOffline({ ok: false, status: 401, error: "Unauthorized" }), false);
  assert.equal(isOffline({ ok: true, data: {} }), false);
});

test("malformed 200 list payloads are invalid_payload, not empty queues", async () => {
  for (const body of [{}, { items: "bad" }, { items: null }]) {
    const result = await withFetch(
      async () => json(200, body),
      () => fetchAttention(),
    );
    assert.equal(result.ok, false);
    assert.equal(result.status, 502);
    assert.equal(result.error, "invalid_payload");
  }
  for (const body of [{}, { approvals: "bad" }, { approvals: null }]) {
    const result = await withFetch(
      async () => json(200, body),
      () => fetchApprovals(),
    );
    assert.equal(result.ok, false);
    assert.equal(result.status, 502);
    assert.equal(result.error, "invalid_payload");
  }
});

test("attention pages carry a lower-bound truncation flag", async () => {
  const ten = Array.from({ length: 10 }, (_, index) => wireItem(index));
  const full = await withFetch(
    async () => json(200, { items: ten, capacity: {} }),
    () => fetchAttention(10),
  );
  assert.equal(full.ok, true);
  assert.equal(full.data.items.length, 10);
  assert.equal(full.data.possiblyTruncated, true);

  const short = await withFetch(
    async () => json(200, { items: ten, capacity: {} }),
    () => fetchAttention(11),
  );
  assert.equal(short.ok, true);
  assert.equal(short.data.possiblyTruncated, false);
});

test("read guards reject stale polls and reads started before a local mutation", () => {
  const guard = createReadGuard();
  const first = beginGuardedRead(guard);
  assert.equal(guardedReadIsCurrent(guard, first), true);

  // A newer poll supersedes the older one even without a local decision.
  const second = beginGuardedRead(guard);
  assert.equal(guardedReadIsCurrent(guard, first), false);
  assert.equal(guardedReadIsCurrent(guard, second), true);

  // Recording a decision invalidates every read already in flight.
  invalidateGuardedReads(guard);
  assert.equal(guardedReadIsCurrent(guard, second), false);

  const third = beginGuardedRead(guard);
  assert.equal(guardedReadIsCurrent(guard, third), true);
  invalidateGuardedReads(guard);
  assert.equal(guardedReadIsCurrent(guard, third), false);
});

test("queue badges and page helpers mark full pages as lower bounds", () => {
  assert.equal(attentionBadgeLabel(100, 0, true), "100+");
  assert.equal(attentionBadgeLabel(100, 12, true), "12+ need you");
  assert.equal(attentionBadgeLabel(5, 2, false), "2 need you");
  assert.equal(attentionBadgeLabel(5, 0, false), "5");

  assert.equal(approvalPageIsFull(50, 50), true);
  assert.equal(approvalPageIsFull(49, 50), false);
  assert.equal(approvalPageIsFull(0, 0), false);
  assert.equal(approvalWaitingBadge(50, true), "50+ waiting");
  assert.equal(approvalWaitingBadge(3, false), "3 waiting");
  assert.equal(approvalWaitingBadge(0, false), "0");
});

test("effect query and UI selection drop stale outside RECONCILING", () => {
  assert.ok(
    !effectsQuery({ status: "UNKNOWN", stale: true }).includes("stale=1"),
  );
  assert.ok(
    effectsQuery({ status: EFFECT_STALE_STATUS, stale: true }).includes("stale=1"),
  );

  let selection = { status: EFFECT_STALE_STATUS, stale: true };
  selection = effectQueueSelection(selection, { type: "status", status: "UNKNOWN" });
  assert.deepEqual(selection, { status: "UNKNOWN", stale: false });
  selection = effectQueueSelection(selection, { type: "stale", stale: true });
  assert.deepEqual(selection, { status: "UNKNOWN", stale: false });

  selection = effectQueueSelection(selection, {
    type: "status",
    status: EFFECT_STALE_STATUS,
  });
  selection = effectQueueSelection(selection, { type: "stale", stale: true });
  assert.deepEqual(selection, { status: EFFECT_STALE_STATUS, stale: true });
  selection = effectQueueSelection(selection, {
    type: "status",
    status: "RECONCILING",
  });
  assert.equal(selection.stale, true);
});

test("approval request pass-through only claims a new pending request when created", async () => {
  const created = await withFetch(
    async () => json(200, { approval: wireApproval(), created: true }),
    () => requestApproval({ tool: "scale_workers" }),
  );
  assert.equal(created.ok, true);
  assert.equal(created.data.created, true);
  assert.equal(created.data.approval.id, "apr-1");
  assert.match(approvalRequestNotice(created.data), /waiting for a human decision/);

  const existing = await withFetch(
    async () =>
      json(200, {
        approval: wireApproval({ state: "rejected", decided_at: "2026-01-01T00:05:00Z" }),
        created: false,
      }),
    () => requestApproval({ tool: "scale_workers" }),
  );
  assert.equal(existing.ok, true);
  assert.equal(existing.data.created, false);
  const existingNotice = approvalRequestNotice(existing.data);
  assert.match(existingNotice, /No new request was created/);
  assert.match(existingNotice, /rejected/);
  assert.ok(!existingNotice.includes("waiting for a human decision"));

  // An older gateway that omits `created` cannot be presented as a new request.
  const missing = await withFetch(
    async () => json(200, { approval: wireApproval() }),
    () => requestApproval({ tool: "scale_workers" }),
  );
  assert.equal(missing.ok, true);
  assert.equal(missing.data.created, false);
  assert.ok(!approvalRequestNotice(missing.data).includes("waiting for"));
});

test("out-of-range timestamps degrade to empty instead of throwing", () => {
  for (const seconds of [1e13, 253_402_300_800, Number.MAX_VALUE]) {
    assert.equal(manifestRecordedAt(seconds), "");
    assert.equal(decisionRecordedAt(seconds), "");
  }
  assert.equal(manifestRecordedAt(253_402_300_799), "23:59:59Z");
  assert.equal(decisionRecordedAt(253_402_300_799), "23:59:59Z");
  assert.equal(manifestRecordedAt(1700000000), "22:13:20Z");
  assert.equal(decisionRecordedAt(1700000000), "22:13:20Z");
});

test("replay durations carry rounded seconds into minutes and hours", () => {
  assert.equal(formatReplayDuration(59_500), "1m 00s");
  assert.equal(formatReplayDuration(119_600), "2m 00s");
  assert.equal(formatReplayDuration(3_599_600), "1h 00m 00s");
  assert.equal(formatReplayDuration(3_600_000), "1h 00m 00s");
  assert.equal(formatReplayDuration(3_661_000), "1h 01m 01s");
  assert.equal(formatReplayDuration(65_000), "1m 05s");
});

test("a later decision page without total keeps the cumulative total", () => {
  const first = appendDecisionPage(
    { records: [], total: 0 },
    {
      decisions: [{ key: "t:s:1", terminal: { success: true } }],
      count: 1,
      total: 150,
      next_cursor: "t:s:1",
    },
  );
  assert.equal(first.total, 150);
  const second = appendDecisionPage(first, {
    decisions: [{ key: "t:s:0", terminal: { success: false } }],
    count: 1,
    next_cursor: null,
  });
  assert.equal(second.records.length, 2);
  assert.equal(second.total, 150);
  assert.equal(second.nextCursor, undefined);

  const refreshed = appendDecisionPage(second, {
    decisions: [{ key: "t:s:old", terminal: {} }],
    total: 160,
    next_cursor: null,
  });
  assert.equal(refreshed.total, 160);
});

test("failed and truncated governance states render honestly", async () => {
  const vite = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
  });
  try {
    const { AttentionWorklist } = await vite.ssrLoadModule(
      "/src/components/panels/AttentionPanel.tsx",
    );
    const failedAttention = renderToStaticMarkup(
      React.createElement(AttentionWorklist, {
        state: "failed",
        failure: "unauthorized (HTTP 401)",
        items: [],
        capacity: null,
      }),
    );
    assert.match(failedAttention, /Worklist read failed/);
    assert.match(failedAttention, /unauthorized \(HTTP 401\)/);
    assert.ok(!failedAttention.includes("Worklist clear"), failedAttention);

    const truncatedAttention = renderToStaticMarkup(
      React.createElement(AttentionWorklist, {
        state: "ready",
        items: [
          {
            id: "att-1",
            case_id: "case-1",
            kind: "needs_human",
            summary: "decide",
            since: 0,
            priority: 1,
          },
        ],
        capacity: null,
        truncated: true,
      }),
    );
    assert.match(truncatedAttention, /Showing the first 1 items; more may be waiting/);

    const { ApprovalQueueBody } = await vite.ssrLoadModule(
      "/src/components/panels/ApprovalPanel.tsx",
    );
    const failedApproval = renderToStaticMarkup(
      React.createElement(ApprovalQueueBody, {
        state: "failed",
        failure: "unauthorized (HTTP 401)",
        notice: null,
        waiting: [],
        decidedHere: [],
        truncated: false,
        pendingId: null,
        onDecide: () => {},
        onRequested: () => {},
      }),
    );
    assert.match(failedApproval, /Approval queue read failed/);
    assert.ok(
      !failedApproval.includes("No approvals waiting"),
      failedApproval,
    );
    assert.ok(!failedApproval.includes("Governance plane offline"), failedApproval);

    const offlineApproval = renderToStaticMarkup(
      React.createElement(ApprovalQueueBody, {
        state: "offline",
        failure: null,
        notice: null,
        waiting: [],
        decidedHere: [],
        truncated: false,
        pendingId: null,
        onDecide: () => {},
        onRequested: () => {},
      }),
    );
    assert.match(offlineApproval, /Governance plane offline/);
    assert.ok(!offlineApproval.includes("No approvals waiting"), offlineApproval);

    const pending = Array.from({ length: 50 }, (_, index) => ({
      id: `apr-${index}`,
      tool: "scale_workers",
      requested_by_kind: "agent",
      requested_by_id: "executor",
      state: "pending",
      requested_at: 0,
      expires_at: 0,
    }));
    const truncatedApproval = renderToStaticMarkup(
      React.createElement(ApprovalQueueBody, {
        state: "ready",
        failure: null,
        notice: null,
        waiting: pending,
        decidedHere: [],
        truncated: true,
        pendingId: null,
        onDecide: () => {},
        onRequested: () => {},
      }),
    );
    assert.match(
      truncatedApproval,
      /Showing the first 50 pending approvals; more may be waiting/,
    );
  } finally {
    await vite.close();
  }
});
