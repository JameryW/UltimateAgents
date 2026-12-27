import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createServer } from "./vite-test-server.mjs";

let vite;
let browser;
let api;

before(async () => {
  vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  browser = await vite.ssrLoadModule("/src/components/panels/FileBrowser.tsx");
  api = await vite.ssrLoadModule("/src/api/endpoints.ts");
});

after(async () => {
  await vite?.close();
});

const file = (path) => ({
  repo_id: "repo",
  path,
  binary: false,
  size: 12,
  content: "fn main() {}",
  language: "rust",
  truncated: false,
  lines: 1,
});

test("extensionless files open directly without a directory guess", async () => {
  const calls = [];
  const result = await browser.resolveRepoPathTarget("Dockerfile", {
    loadFile: async (path) => {
      calls.push(["file", path]);
      return file(path);
    },
    loadDirectory: async (path) => {
      calls.push(["directory", path]);
      return { entries: [] };
    },
  });
  assert.equal(result.kind, "file");
  assert.equal(result.path, "Dockerfile");
  assert.equal(result.data.path, "Dockerfile");
  assert.deepEqual(calls, [["file", "Dockerfile"]]);
});

test("dotted directories and ordinary directories fall back from file to directory", async () => {
  for (const path of ["pkg.v1", "src"]) {
    const calls = [];
    const result = await browser.resolveRepoPathTarget(path, {
      loadFile: async (target) => {
        calls.push(["file", target]);
        throw new Error("not a regular file");
      },
      loadDirectory: async (target) => {
        calls.push(["directory", target]);
        return { entries: [{ name: "a.ts", path: `${target}/a.ts`, type: "file", size: 1 }] };
      },
    });
    assert.equal(result.kind, "directory");
    assert.equal(result.path, path);
    assert.equal(result.data.entries[0].name, "a.ts");
    assert.deepEqual(calls, [["file", path], ["directory", path]]);
  }
});

test("a trailing slash opens the directory without trying it as a file", async () => {
  const calls = [];
  const result = await browser.resolveRepoPathTarget("src/", {
    loadFile: async () => {
      calls.push("file");
      return file("src");
    },
    loadDirectory: async (path) => {
      calls.push(`dir:${path}`);
      return { entries: [] };
    },
  });
  assert.equal(result.kind, "directory");
  assert.equal(result.path, "src");
  assert.deepEqual(calls, ["dir:src"]);
});

test("both misses reject with context; timeout/AbortError do not issue a second RPC", async () => {
  const fileError = new Error("no file");
  const directoryError = new Error("no directory");
  await assert.rejects(
    browser.resolveRepoPathTarget("missing", {
      loadFile: async () => { throw fileError; },
      loadDirectory: async () => { throw directoryError; },
    }),
    (error) => {
      assert.ok(error instanceof browser.RepoOpenTargetError);
      assert.equal(error.path, "missing");
      assert.equal(error.fileError, fileError);
      assert.equal(error.directoryError, directoryError);
      return true;
    },
  );

  let directoryCalls = 0;
  const timeout = new api.RepoRequestTimeoutError("getFile", 20);
  await assert.rejects(
    browser.resolveRepoPathTarget("slow", {
      loadFile: async () => { throw timeout; },
      loadDirectory: async () => {
        directoryCalls += 1;
        return { entries: [] };
      },
    }, (error) => !(error instanceof api.RepoRequestTimeoutError)),
    (error) => error === timeout,
  );
  assert.equal(directoryCalls, 0);
});

test("withRepoDeadline aborts on timeout even if the RPC never settles", async () => {
  let capturedSignal;
  const started = Date.now();
  await assert.rejects(
    api.withRepoDeadline((signal) => {
      capturedSignal = signal;
      return new Promise(() => {});
    }, { timeoutMs: 25 }, "listDir"),
    (error) => {
      assert.ok(error instanceof api.RepoRequestTimeoutError);
      assert.equal(error.what, "listDir");
      assert.equal(error.timeoutMs, 25);
      assert.match(error.message, /listDir timed out after 25ms/);
      return true;
    },
  );
  assert.equal(capturedSignal.aborted, true);
  assert.ok(Date.now() - started >= 15, "must wait for the deadline rather than rejecting synchronously");
});

test("withRepoDeadline propagates parent cancellation and honors success", async () => {
  const controller = new AbortController();
  let capturedSignal;
  const pending = api.withRepoDeadline((signal) => {
    capturedSignal = signal;
    return new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  }, { signal: controller.signal, timeoutMs: 5000 }, "listDir");
  controller.abort();
  await assert.rejects(pending, (error) => error instanceof Error && error.name === "AbortError");
  assert.equal(capturedSignal.aborted, true);

  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  let called = false;
  await assert.rejects(
    api.withRepoDeadline(async () => {
      called = true;
      return "never";
    }, { signal: alreadyAborted.signal }, "getFile"),
    (error) => error instanceof Error && error.name === "AbortError",
  );
  assert.equal(called, false);

  const ok = await api.withRepoDeadline(async (signal) => {
    assert.equal(signal.aborted, false);
    return { entries: [] };
  }, { timeoutMs: 100 }, "listRepos");
  assert.deepEqual(ok, { entries: [] });
});
