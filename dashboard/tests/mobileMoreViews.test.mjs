import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "./vite-test-server.mjs";

const dashboardRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

const baseProps = {
  connected: true,
  grpcState: "connected",
  grpcExhausted: false,
  dashGrpcState: "connected",
  theme: "dark",
  onToggleTheme: () => {},
  onLogout: () => {},
  onReconnectGrpc: () => {},
  onReconnectDashGrpc: () => {},
  fetchErrors: {},
  grpcStale: false,
  health: { available: true, status: "healthy", version: "0.2.1", components: [] },
  workers: { available: true, workers: [], total: 0, available_count: 0 },
  tasks: { available: true, tasks: [], total: 0, status_counts: {}, pending_task_count: 0 },
  scheduler: { available: false, is_running: false, night_window: null, jobs: [], execution_history: [] },
  eventLog: [],
  metrics: null,
  interactionLog: {},
  selectedTask: null,
  selectedTaskId: null,
  taskHistoryLoading: false,
  onSelectTask: () => {},
  onPauseTask: async () => ({ success: true }),
  onResumeTask: async () => ({ success: true }),
  onCancelTask: async () => ({ success: true }),
  onRefresh: async () => {},
  onFlush: () => {},
  onTaskCreated: () => {},
  onOptimisticAdd: () => {},
};

function mobileNavMarkup(html) {
  const match = html.match(/<nav class="terminal-mobile-nav"[\s\S]*?<\/nav>/);
  assert.ok(match, "mobile navigation should render");
  return match[0];
}

test("compact navigation shows four primary views plus a More tab", async () => {
  const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { TerminalDashboard } = await vite.ssrLoadModule("/src/components/terminal/TerminalDashboard.tsx");
    const html = renderToStaticMarkup(React.createElement(TerminalDashboard, {
      ...baseProps,
      onSetTheme: () => {},
      initialView: "overview",
    }));
    const mobile = mobileNavMarkup(html);
    assert.equal((mobile.match(/<button/g) ?? []).length, 5, "four primary buttons + More");
    for (const label of ["概览", "任务", "工作节点", "实时决策", "更多"]) {
      assert.ok(mobile.includes(`</span>${label}`), `primary nav should show ${label}`);
    }
    for (const secondary of ["企业治理", "检索", "记忆", "日志", "推理实验", "待办", "审批", "收据"]) {
      assert.ok(!mobile.includes(`</span>${secondary}`), `secondary view ${secondary} belongs in More, not the primary row`);
    }
    assert.match(mobile, /class="terminal-mobile-more"[^>]*aria-haspopup="dialog"[^>]*aria-expanded="false"[^>]*aria-controls="terminal-more-sheet"[^>]*aria-label="更多视图"/);
    assert.match(mobile, /aria-current="page"/);

    // The desktop tab strip still exposes all 12 destinations directly.
    const tabs = html.match(/<nav class="terminal-tabs"[\s\S]*?<\/nav>/)?.[0] ?? "";
    assert.equal((tabs.match(/<button/g) ?? []).length, 12);
    for (const label of ["概览", "企业治理", "任务", "工作节点", "检索", "记忆", "日志", "推理实验", "实时决策", "待办", "审批", "收据"]) {
      assert.ok(tabs.includes(label), `desktop tabs should keep ${label}`);
    }
  } finally {
    await vite.close();
  }
});

test("More tab becomes the current secondary view and keeps its active state", async () => {
  const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { TerminalDashboard } = await vite.ssrLoadModule("/src/components/terminal/TerminalDashboard.tsx");
    const html = renderToStaticMarkup(React.createElement(TerminalDashboard, {
      ...baseProps,
      onSetTheme: () => {},
      initialView: "logs",
    }));
    const mobile = mobileNavMarkup(html);
    assert.match(mobile, /class="terminal-mobile-more active"[^>]*aria-label="更多视图，当前：日志"/);
    assert.match(mobile, /<span aria-hidden="true">☷<\/span>日志<\/button>/);
    assert.equal((mobile.match(/aria-current="page"/g) ?? []).length, 1, "exactly the More tab represents the active secondary view");
  } finally {
    await vite.close();
  }
});

test("More sheet is a focus-trapped modal with backdrop, Escape and selection close paths", () => {
  const source = readFileSync(join(dashboardRoot, "src/components/terminal/TerminalDashboard.tsx"), "utf8");
  assert.match(source, /const MOBILE_PRIMARY_VIEWS: ReadonlySet<TerminalView> = new Set\(\["overview", "tasks", "workers", "realtime"\]\)/);
  assert.match(source, /const MOBILE_SECONDARY_VIEWS = VIEWS\.filter/);
  assert.match(source, /className="terminal-more-backdrop" role="presentation" onClick=\{closeMobileMore\}/);
  assert.match(source, /id="terminal-more-sheet"[\s\S]*?role="dialog"[\s\S]*?aria-modal="true"[\s\S]*?aria-labelledby="terminal-more-title"/);
  assert.match(source, /className="terminal-more-close" aria-label="关闭更多视图" onClick=\{closeMobileMore\}/);
  assert.match(source, /MOBILE_SECONDARY_VIEWS\.map\(\(item\) => \(/);
  assert.match(source, /className=\{`terminal-more-item\$\{view === item\.id \? " is-active" : ""\}`\}/);
  assert.match(source, /onClick=\{\(\) => selectMobileView\(item\.id\)\}/);
  assert.match(source, /onClick=\{\(event\) => event\.stopPropagation\(\)\}/);
  assert.match(source, /if \(event\.key !== "Tab"\) return;/);
  assert.match(source, /if \(event\.shiftKey && document\.activeElement === first\)/);
  assert.match(source, /mobileMoreCloseRef\.current\?\.focus\(\)/);
  assert.match(source, /event\.key === "Escape" && mobileMoreOpen[\s\S]*?closeMobileMore\(\)/);
  assert.match(source, /setMobileMoreOpen\(false\);\s*mobileMoreButtonRef\.current\?\.focus\(\);/);
});
