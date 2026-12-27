import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "./vite-test-server.mjs";

import { normaliseRestDashboardEvent, mergeDashboardEvents } from "../src/lib/dashboardEvents.ts";
import {
  dashboardStreamUrl,
  fetchDashboardStreamTicket,
  planDashboardReconnect,
} from "../src/lib/dashboardTransport.ts";
import { taskEventReplayKey, shouldToastTaskEvent } from "../src/lib/taskSnapshots.ts";
import { aggregateSubtaskProgress } from "../src/lib/taskProgress.ts";

test("REST history keeps top-level ids and merges with the equivalent live failure", () => {
  const historical = normaliseRestDashboardEvent({
    timestamp: "2026-12-27T01:02:03Z",
    type: "subtask_failed",
    task_id: "t1",
    subtask_id: "s1",
    data: { error: "timed out" },
  });
  assert.ok(historical);
  assert.equal(historical.timestamp, "2026-12-27T01:02:03.000Z");
  assert.equal(historical.details.task_id, "t1");
  assert.equal(historical.details.subtask_id, "s1");

  const live = normaliseRestDashboardEvent({
    timestamp: "2026-12-27T01:02:03.000Z",
    type: "subtask_failed",
    details: { task_id: "t1", subtask_id: "s1", error: "timed out" },
  });
  assert.equal(mergeDashboardEvents([historical], [live]).length, 1);
});

test("progress averages every known subtask and a completed step does not complete a running subtask", () => {
  const agg = aggregateSubtaskProgress([
    { id: "s1", status: "completed", step_status: "completed", percent: 100, depends_on: [] },
    { id: "s2", status: "in_progress", step_status: "completed", percent: 42, depends_on: [] },
    { id: "s3", status: "pending", depends_on: [] },
  ]);
  assert.equal(agg.total, 3);
  assert.equal(agg.completed, 1);
  assert.equal(agg.percent, 47);
});

test("replay dedupe separates repeated same-type events with different payloads", () => {
  const base = { type: "subtask_progress", task_id: "t1", subtask_id: "s1", timestamp: "" };
  const first = taskEventReplayKey({ ...base, data: { percent: 10 } });
  const second = taskEventReplayKey({ ...base, data: { percent: 20 } });
  assert.notEqual(first, second);
  assert.equal(first, taskEventReplayKey({ ...base, data: { percent: 10 } }));
});

test("only recent events produce fresh toasts", () => {
  const now = Date.parse("2026-12-27T01:00:00Z");
  assert.equal(shouldToastTaskEvent({ timestamp: "2026-12-27T00:59:50Z" }, now), true);
  assert.equal(shouldToastTaskEvent({ timestamp: "2026-12-27T00:50:00Z" }, now), false);
  assert.equal(shouldToastTaskEvent({ timestamp: "" }, now), false);
});

test("SSE reconnect leaves repeated open-error cycles, and tickets never put the session token in the URL", async () => {
  let state = { retryCount: 0, grpcFailures: 5, sseFailures: 0 };
  const first = planDashboardReconnect(state, "sse");
  assert.equal(first.target, "sse");
  state = first.state;
  const second = planDashboardReconnect(state, "sse");
  assert.equal(second.target, "grpc");
  assert.equal(second.state.grpcFailures, 0);
  assert.equal(second.state.sseFailures, 0);

  assert.equal(dashboardStreamUrl("abc+/="), "/dashboard/api/stream?ticket=abc%2B%2F%3D");
  const calls = [];
  const ticket = await fetchDashboardStreamTicket(async (url, init) => {
    calls.push({ url, init });
    return { ok: true, async json() { return { ticket: "one-shot" }; } };
  }, "signed-session");
  assert.equal(ticket, "one-shot");
  assert.equal(calls[0].url, "/dashboard/api/stream/ticket");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.Authorization, "Bearer signed-session");
  assert.ok(!String(calls[0].url).includes("signed-session"));
});

test("task output files accept Gateway file_path/change_type aliases and duration uses live now", async () => {
  const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { collectOutputFiles } = await vite.ssrLoadModule("/src/components/panels/TaskDetail.tsx");
    const files = collectOutputFiles([
      {
        timestamp: "2026-12-27T01:00:00Z",
        type: "subtask_completed",
        task_id: "t1",
        subtask_id: "s1",
        data: {
          modified_files: [
            { file_path: "src/a.ts", change_type: "modified" },
            { path: "Dockerfile", type: "created" },
            { nonsense: true },
          ],
        },
      },
    ]);
    assert.deepEqual(files, [
      { path: "src/a.ts", type: "modified", subtask: "s1" },
      { path: "Dockerfile", type: "created", subtask: "s1" },
    ]);

    const { taskDisplayEndMs, formatTaskDuration } = await vite.ssrLoadModule("/src/components/panels/TasksPanel.tsx");
    const now = Date.parse("2026-12-27T02:00:00Z");
    assert.equal(formatTaskDuration("2026-12-27T01:50:00Z", "2026-12-27T02:00:00Z"), "10m");
    assert.equal(
      taskDisplayEndMs({ status: "in_progress", updated_at: "2026-12-27T01:59:30Z" }, now),
      now,
    );
    assert.equal(
      taskDisplayEndMs({ status: "completed", updated_at: "2026-12-27T01:50:00Z" }, now),
      Date.parse("2026-12-27T01:50:00Z"),
    );
  } finally {
    await vite.close();
  }
});
