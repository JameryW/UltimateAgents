import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "./vite-test-server.mjs";

let vite;
let inference;

before(async () => {
  vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  inference = await vite.ssrLoadModule("/src/components/panels/InferencePanel.tsx");
});

after(async () => {
  await vite?.close();
});

const job = (key, state = "completed", version = 1) => ({ key, state, version });
const resource = (key, capacity = 1) => ({ key, capacity, holders: {}, queue: [] });
const ops = (jobs, extra = {}) => ({
  jobs,
  resources: [],
  outbox: { pending: { count: 0, oldest_age_seconds: 0 } },
  leases: {},
  ...extra,
});

test("operations page query carries limit and an encoded keyset cursor", () => {
  const { operationsPageQuery } = inference;
  assert.equal(operationsPageQuery(), "inference/operations?limit=500");
  assert.equal(
    operationsPageQuery("exp:1/job", 250),
    "inference/operations?limit=250&after=exp%3A1%2Fjob",
  );
  assert.equal(operationsPageQuery("", 5000), "inference/operations?limit=1000");
});

test("mergeOperationsPage de-duplicates jobs/resources and lets newer records win", () => {
  const { emptyOperations, mergeOperationsPage } = inference;
  const first = {
    ...ops([job("a", "running", 1), job("b", "cleanup_pending", 2)], {
      resources: [resource("gpu", 1), { ...resource("cpu", 4), holders: { a: {} } }],
      outbox: { pending: { count: 2, oldest_age_seconds: 10 } },
      leases: { cleanup_pending: { count: 1 } },
      next_cursor: "page-2",
    }),
  };
  const second = ops([job("b", "stopped", 3), job("c", "submission_unknown", 4)], {
    resources: [resource("gpu", 2)],
    outbox: { pending: { count: 1, oldest_age_seconds: 5 } },
    leases: { cleanup_pending: { count: 0 } },
    next_cursor: null,
  });
  const merged = mergeOperationsPage(mergeOperationsPage(emptyOperations(), first), second);
  assert.deepEqual(merged.jobs.map((item) => item.key), ["a", "b", "c"]);
  assert.deepEqual(merged.jobs.find((item) => item.key === "b"), job("b", "stopped", 3));
  assert.deepEqual(merged.resources.map((item) => [item.key, item.capacity]), [["gpu", 2], ["cpu", 4]]);
  assert.equal(merged.outbox.pending.count, 1);
  assert.equal(merged.leases.cleanup_pending.count, 0);
  assert.equal(merged.next_cursor, null);
});

test("collectAllOperationsPages exhausts pages so recovery jobs beyond the first 100 are reachable", async () => {
  const { collectAllOperationsPages } = inference;
  const firstJobs = Array.from({ length: 100 }, (_, index) => job(`job-${String(index).padStart(3, "0")}`));
  const stuck = job("job-101", "cleanup_pending", 7);
  const pages = {
    "": { ...ops(firstJobs), next_cursor: "job-099" },
    "job-099": { ...ops([stuck]), next_cursor: null },
  };
  const calls = [];
  const result = await collectAllOperationsPages(async (after) => {
    calls.push(after);
    return pages[after];
  });
  assert.deepEqual(calls, ["", "job-099"]);
  assert.equal(result.pagesLoaded, 2);
  assert.equal(result.truncated, false);
  assert.equal(result.nextCursor, null);
  assert.equal(result.operations.jobs.length, 101);
  assert.ok(result.operations.jobs.some((item) => item.key === "job-101" && item.state === "cleanup_pending"));
});

test("a page cap or repeated cursor stops with a truncation signal", async () => {
  const { collectAllOperationsPages } = inference;
  const pages = {
    "": { ...ops([job("first")]), next_cursor: "next" },
    next: { ...ops([job("second")]), next_cursor: "next" },
  };
  const capped = await collectAllOperationsPages(async (after) => pages[after], 1);
  assert.equal(capped.pagesLoaded, 1);
  assert.equal(capped.truncated, true);
  assert.equal(capped.nextCursor, "next");
  assert.deepEqual(capped.operations.jobs.map((item) => item.key), ["first"]);

  const repeatedCalls = [];
  const repeated = await collectAllOperationsPages(async (after) => {
    repeatedCalls.push(after);
    return pages[after];
  }, 10);
  assert.deepEqual(repeatedCalls, ["", "next"]);
  assert.equal(repeated.truncated, true);
  assert.equal(repeated.nextCursor, "next");
  assert.equal(repeated.pagesLoaded, 2);
});

test("InferenceBoard renders a truncation warning while still listing recovery rows", () => {
  const { InferenceBoard } = inference;
  const recovered = job("job-recover", "cleanup_pending", 3);
  recovered.remote_id = "remote-9";
  const operations = { ...ops([recovered]), next_cursor: "more" };
  const html = renderToStaticMarkup(React.createElement(InferenceBoard, {
    terminal: true,
    experiments: [{ key: "exp-1", state: "completed" }],
    operations,
    operationsTruncated: true,
    onDownload: () => {},
    onRecoveryChange: () => {},
  }));
  assert.match(html, /data-testid="terminal-inference-ops-truncated"/);
  assert.match(html, /恢复列表可能不完整/);
  assert.match(html, /data-testid="terminal-inference-recovery"/);
  assert.match(html, /job-recover/);

  const noWarning = renderToStaticMarkup(React.createElement(InferenceBoard, {
    terminal: true,
    experiments: [],
    operations: ops([]),
    onDownload: () => {},
  }));
  assert.doesNotMatch(noWarning, /terminal-inference-ops-truncated/);
});
