import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "./vite-test-server.mjs";

let vite;
let charts;
let taskChart;
let metricsPanel;

before(async () => {
  vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  charts = await vite.ssrLoadModule("/src/components/charts/MetricsTrendChart.tsx");
  taskChart = await vite.ssrLoadModule("/src/components/charts/TaskTrendChart.tsx");
  metricsPanel = await vite.ssrLoadModule("/src/components/panels/MetricsPanel.tsx");
});

after(async () => {
  await vite?.close();
});

const sample = (timestamp, overrides = {}) => ({
  timestamp,
  events_per_minute: 10,
  avg_duration_ms: 5000,
  error_rate: 0.1,
  cluster_utilization: 50,
  ...overrides,
});

const metrics = (trend) => ({
  task: {
    avg_duration_ms: 1000,
    p50_duration_ms: 900,
    p95_duration_ms: 2000,
    p99_duration_ms: 2500,
    retry_rate: 0.05,
    slow_tasks_count: 0,
    total_completed: 3,
    total_failed: 1,
    success_rate: 0.75,
  },
  worker: {
    avg_heartbeat_age_seconds: 1.2,
    per_worker_tool_calls: {},
    per_worker_subtask_count: {},
    cluster_load_pct: 30,
  },
  event: { events_per_minute: 4, error_spike: false, event_type_counts: {} },
  system: { uptime_seconds: 3600, rate_limiter_remaining_ratio: 1, cluster_utilization_pct: 30 },
  trend,
});

test("metricTrendValue uses consistent display units and does not scale cluster utilization twice", () => {
  const { metricTrendValue } = charts;
  assert.equal(metricTrendValue("avg_duration_ms", 5000), 5);
  assert.equal(metricTrendValue("error_rate", 0.1), 10);
  assert.equal(metricTrendValue("cluster_utilization", 50), 50);
  assert.equal(metricTrendValue("events_per_minute", 12.5), 12.5);
});

test("the cluster series is plotted on a 0–100 scale instead of dominating a 5000 tick", () => {
  const html = renderToStaticMarkup(React.createElement(charts.MetricsTrendChart, {
    trend: [sample(1700000000), sample(1700000060)],
  }));
  assert.match(html, /Metrics Trend/);
  assert.doesNotMatch(html, />5000</);
  assert.match(html, />39</);
});

test("task trend windows have exactly N buckets and ignore out-of-window/future events", () => {
  const { buildTaskTrendBuckets } = taskChart;
  const at = (month, day, hour, minute) => new Date(2026, month, day, hour, minute, 0).getTime();
  const now = at(11, 27, 10, 45);
  const events = [
    { timestamp: new Date(at(11, 27, 9, 50)).toISOString(), type: "subtask_failed", details: {} },
    { timestamp: new Date(at(11, 27, 10, 5)).toISOString(), type: "task_submitted", details: {} },
    { timestamp: new Date(at(11, 27, 10, 20)).toISOString(), type: "subtask_failed", details: {} },
    { timestamp: new Date(at(11, 27, 11, 0)).toISOString(), type: "task_completed", details: {} },
    { timestamp: new Date(at(11, 20, 23, 55)).toISOString(), type: "subtask_failed", details: {} },
    { timestamp: new Date(at(11, 21, 0, 5)).toISOString(), type: "subtask_failed", details: {} },
  ];

  const oneHour = buildTaskTrendBuckets(events, "1h", now);
  assert.equal(oneHour.length, 1);
  assert.equal(oneHour[0].submitted, 1);
  assert.equal(oneHour[0].failed, 1);
  assert.equal(oneHour.reduce((sum, bucket) => sum + bucket.completed, 0), 0);

  const oneDay = buildTaskTrendBuckets(events, "24h", now);
  assert.equal(oneDay.length, 24);
  assert.equal(oneDay.reduce((sum, bucket) => sum + bucket.submitted, 0), 1);
  assert.equal(oneDay.reduce((sum, bucket) => sum + bucket.failed, 0), 2);

  const week = buildTaskTrendBuckets(events, "7d", now);
  assert.equal(week.length, 7);
  assert.equal(week.reduce((sum, bucket) => sum + bucket.failed, 0), 3);
  assert.equal(week.reduce((sum, bucket) => sum + bucket.completed, 0), 0);
});

test("CSV export uses the supplied effective trend rather than always the 1h snapshot trend", () => {
  const { buildMetricsCsv } = metricsPanel;
  const fallback = [sample(1800000000, { events_per_minute: 99 })];
  const extended = [
    sample(1700000000, { events_per_minute: 7 }),
    sample(1700000060, { events_per_minute: 8 }),
  ];
  const csv = buildMetricsCsv(metrics(fallback), extended);
  assert.match(csv, new RegExp(new Date(1700000000 * 1000).toISOString()));
  assert.match(csv, new RegExp(new Date(1700000060 * 1000).toISOString()));
  assert.doesNotMatch(csv, new RegExp(new Date(1800000000 * 1000).toISOString()));
  assert.match(csv, /,7,5000,0.1,50/);

  const defaultCsv = buildMetricsCsv(metrics(fallback));
  assert.match(defaultCsv, new RegExp(new Date(1800000000 * 1000).toISOString()));

  const html = renderToStaticMarkup(React.createElement(metricsPanel.MetricsPanel, {
    metrics: metrics(fallback),
  }));
  assert.match(html, /Export CSV/);
  assert.match(html, /Metrics Trend/);
});
