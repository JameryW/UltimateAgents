import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  LatestTaskGate,
  RequestTimeoutError,
  STATUS_REQUEST_TIMEOUT_MS,
  fetchWithTimeout,
  shouldAutoRunDemo,
} from "../src/lib/realtime.ts";

function hangingFetch(onSignal) {
  return (_input, init) => new Promise((_resolve, reject) => {
    onSignal(init.signal);
    init.signal.addEventListener(
      "abort",
      () => reject(new DOMException("The operation was aborted.", "AbortError")),
      { once: true },
    );
  });
}

test("fetchWithTimeout aborts a stalled request with a readable timeout error", async () => {
  let captured;
  const request = fetchWithTimeout(
    "/dashboard/api/realtime/decide",
    { method: "POST" },
    25,
    hangingFetch((signal) => { captured = signal; }),
  );
  await assert.rejects(
    request,
    (error) => error instanceof RequestTimeoutError && error.message.includes("超时"),
  );
  assert.equal(captured.aborted, true);
});

test("fetchWithTimeout forwards an external abort without misreporting a timeout", async () => {
  const external = new AbortController();
  let captured;
  const request = fetchWithTimeout(
    "/dashboard/api/realtime/decide",
    { method: "POST", signal: external.signal },
    5_000,
    hangingFetch((signal) => { captured = signal; }),
  );
  external.abort();
  await assert.rejects(
    request,
    (error) => error.name === "AbortError" && !(error instanceof RequestTimeoutError),
  );
  assert.equal(captured.aborted, true);
});

test("fetchWithTimeout passes request options and resolves successful responses", async () => {
  const expected = new Response("ok", { status: 200 });
  let received;
  const result = await fetchWithTimeout(
    "/health",
    { method: "POST", headers: { "X-Test": "1" }, cache: "no-store" },
    1_000,
    async (input, init) => {
      received = { input, init };
      return expected;
    },
  );
  assert.equal(result, expected);
  assert.equal(received.input, "/health");
  assert.equal(received.init.method, "POST");
  assert.equal(received.init.headers["X-Test"], "1");
  assert.equal(received.init.cache, "no-store");
  assert.ok(received.init.signal instanceof AbortSignal);
  assert.equal(received.init.signal.aborted, false);
  assert.ok(STATUS_REQUEST_TIMEOUT_MS < 8_000, "status requests must settle before the next 8s poll");
});

test("LatestTaskGate lets only the newest async selection commit", async () => {
  const gate = new LatestTaskGate();
  const committed = [];
  let resolveFirst;
  let resolveSecond;
  const firstRead = new Promise((resolve) => { resolveFirst = resolve; });
  const secondRead = new Promise((resolve) => { resolveSecond = resolve; });
  const commit = async (token, read, label) => {
    const value = await read;
    if (gate.isCurrent(token)) committed.push(value);
  };

  const first = gate.begin();
  const firstCommit = commit(first, firstRead, "A");
  const second = gate.begin();
  assert.equal(gate.isCurrent(first), false);
  assert.equal(gate.isCurrent(second), true);
  const secondCommit = commit(second, secondRead, "B");
  resolveSecond("B");
  await secondCommit;
  resolveFirst("A");
  await firstCommit;
  assert.deepEqual(committed, ["B"]);

  gate.invalidate();
  assert.equal(gate.isCurrent(second), false);
});

test("auto-run predicate requires the bundled demo marker and all ready conditions", () => {
  const ready = {
    alreadyRan: false,
    imageIsBundledDemo: true,
    decisionOnline: true,
    hasDecision: false,
    pending: false,
    hasError: false,
  };
  assert.equal(shouldAutoRunDemo(ready), true);
  assert.equal(
    shouldAutoRunDemo({ ...ready, imageIsBundledDemo: false }),
    false,
    "an uploaded/private screenshot must never auto-submit",
  );
  for (const condition of [
    "alreadyRan",
    "hasDecision",
    "pending",
    "hasError",
  ]) {
    assert.equal(shouldAutoRunDemo({ ...ready, [condition]: true }), false, condition);
  }
  assert.equal(shouldAutoRunDemo({ ...ready, decisionOnline: false }), false);
});

test("realtime panel wiring keeps provenance, cancellation, and refresh isolation explicit", () => {
  const panel = readFileSync(
    new URL("../src/components/panels/RealtimeDecisionPanel.tsx", import.meta.url),
    "utf8",
  );
  assert.match(panel, /label:\s*"演示帧 · Settings",\s*isBundledDemo:\s*true/);
  assert.match(panel, /isBundledDemo:\s*false/);
  assert.match(panel, /isBundledDemo:\s*entry\.imageIsBundledDemo/);
  assert.match(panel, /shouldAutoRunDemo\(\{/);
  assert.match(panel, /imageIsBundledDemo:\s*image\?\.isBundledDemo === true/);
  assert.match(panel, /void runDecision\(DEFAULT_PROMPT\.prompt, demoImage\)/);
  assert.match(panel, /fetchWithTimeout\(/);
  assert.match(panel, /signal:\s*controller\.signal/);
  assert.match(panel, /decisionAbortRef\.current\?\.abort\(\)/);
  assert.match(panel, /decisionController\?\.abort\(\)/);
  assert.match(panel, /statusController\?\.abort\(\)/);
  assert.match(panel, /selectionGate\.begin\(\)/);
  assert.match(panel, /selectionGate\.isCurrent\(selection\)/);
  assert.match(panel, /decisionGate\.isCurrent\(run\)/);
  assert.match(
    panel,
    /\.then\(async \(response\): Promise<SessionsOutcome> => \{/,
    "sessions request is settled independently",
  );
  assert.match(panel, /\.catch\(\(error: unknown\): SessionsOutcome => \(\{/);
  assert.match(panel, /const sessionsOutcome = await sessionRequest;\s*if \(generation !== statusGeneration\.current \|\| controller\.signal\.aborted\) return;/);
});

test("nginx body envelope exceeds the 8 MiB raw screenshot base64 envelope", () => {
  const config = readFileSync(
    new URL("../../docker/nginx-dashboard.conf", import.meta.url),
    "utf8",
  );
  const match = config.match(/^\s*client_max_body_size\s+(\d+)m;\s*$/m);
  assert.ok(match, "client_max_body_size must be configured explicitly");
  const maxBody = Number(match[1]) * 1024 * 1024;
  const maxBase64 = Math.ceil(((8 * 1024 * 1024) / 3)) * 4;
  assert.ok(maxBody > maxBase64, `${maxBody} must exceed base64 envelope ${maxBase64}`);
});
