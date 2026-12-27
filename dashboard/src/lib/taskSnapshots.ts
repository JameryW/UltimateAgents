import type { DashboardEvent, SubtaskSummary, TaskEvent, TaskSummary, TasksData } from "../types/dashboard.ts";
import { normalizeGrpcStatus } from "./grpcStatus.ts";
import { taskTimestampToISO } from "./grpcTimestamp.ts";

export type TaskStatusSnapshot = Pick<TaskSummary, "status" | "updated_at">;

/** Identifies the exact optimistic mutation a rollback is allowed to undo. */
export interface OptimisticStatusMutation {
  status: string;
  updated_at: string;
}

type RetryAwareTask = TaskSummary & { retry_reopened_at?: string };
export type AttemptAwareSubtask = SubtaskSummary & { dispatch_attempt?: number };

const TERMINAL_TASK_STATUSES = new Set(["completed", "failed", "cancelled"]);
const TERMINAL_SUBTASK_STATUSES = new Set(["completed", "failed", "cancelled"]);
const ACTIVE_SUBTASK_STATUSES = new Set(["pending", "assigned", "in_progress", "retrying"]);
const TOAST_MAX_EVENT_AGE_MS = 30_000;
const TOAST_MAX_FUTURE_SKEW_MS = 5_000;

function timestampMs(value: string): number | undefined {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/** A missing/invalid event time is never considered fresh enough to revert state. */
export function isTimestampAtLeastAsNew(timestamp: string, current: string): boolean {
  const incoming = timestampMs(timestamp);
  if (incoming === undefined) return false;
  const existing = timestampMs(current);
  return existing === undefined || incoming >= existing;
}

export function ignoresLateStart(status: string, eventType: string): boolean {
  return (["completed", "failed", "cancelled", "paused"].includes(status))
    && ["subtask_assigned", "subtask_started"].includes(eventType);
}

export function terminalEventStatus(eventType: string, currentStatus?: string): "failed" | "cancelled" {
  return eventType === "task_cancelled" || currentStatus === "cancelled" ? "cancelled" : "failed";
}

/** The legacy task snapshot uses Failed for cancellation; history retains its cause. */
export function restoreCancelledTasks(data: TasksData, events: DashboardEvent[]): TasksData {
  const cancelled = new Set(events.filter((event) => event.type === "task_cancelled")
    .map((event) => event.details.task_id).filter((id): id is string => typeof id === "string"));
  const tasks = data.tasks.map((task) => cancelled.has(task.id) ? { ...task, status: "cancelled" } : task);
  const status_counts: Record<string, number> = {};
  for (const task of tasks) status_counts[task.status] = (status_counts[task.status] ?? 0) + 1;
  return { ...data, tasks, status_counts, pending_task_count: status_counts.pending ?? status_counts.submitted ?? 0 };
}

/** Explicit fresh retry reopens a failed task; pause/cancellation/completion stay authoritative. */
export function retryParentState(task: TaskSummary, timestamp: string): Pick<TaskSummary, "status" | "updated_at"> {
  if (["paused", "cancelled", "completed"].includes(task.status)
    || !isTimestampAtLeastAsNew(timestamp, task.updated_at)) {
    return { status: task.status, updated_at: task.updated_at };
  }
  return { status: "in_progress", updated_at: timestamp };
}

/**
 * Chronology/terminal guards for task-level lifecycle events.
 * Returns null when the event must not overwrite the current state.
 */
export function applyTaskLifecycleStatus(
  existing: TaskStatusSnapshot,
  eventType: string,
  timestamp: string,
): TaskStatusSnapshot | null {
  const status = existing.status;
  const stamp = timestamp || existing.updated_at;
  switch (eventType) {
    case "task_completed":
      if (TERMINAL_TASK_STATUSES.has(status)) return null;
      return { status: "completed", updated_at: stamp };
    case "task_failed":
      if (TERMINAL_TASK_STATUSES.has(status)) return null;
      return { status: "failed", updated_at: stamp };
    case "task_cancelled":
      if (status === "completed" || status === "cancelled") return null;
      if (status === "failed") {
        return isTimestampAtLeastAsNew(timestamp, existing.updated_at)
          ? { status: "cancelled", updated_at: timestamp }
          : null;
      }
      return { status: "cancelled", updated_at: stamp };
    case "task_paused":
      if (status === "paused" || TERMINAL_TASK_STATUSES.has(status)) return null;
      if (!isTimestampAtLeastAsNew(timestamp, existing.updated_at)) return null;
      return { status: "paused", updated_at: timestamp };
    case "task_resumed":
      if (status === "completed" || status === "cancelled") return null;
      if (!isTimestampAtLeastAsNew(timestamp, existing.updated_at)) return null;
      if (status === "failed" || status === "paused" || !TERMINAL_TASK_STATUSES.has(status)) {
        return { status: "in_progress", updated_at: timestamp };
      }
      return null;
    default:
      return null;
  }
}

type WireTask = Omit<TaskSummary, "created_at" | "updated_at"> & {
  created_at: string | number;
  updated_at: string | number;
};

/** SSE snapshots carry numeric Unix seconds; gRPC conversion already yields ISO. */
export function normalizeTaskSnapshot(data: Omit<TasksData, "tasks"> & { tasks: WireTask[] }): TasksData {
  const iso = (value: string | number) => typeof value === "number"
    ? (Number.isFinite(value) ? taskTimestampToISO(BigInt(Math.trunc(value))) : "")
    : value;
  const tasks = data.tasks.map((task) => ({
    ...task,
    status: normalizeGrpcStatus(task.status),
    subtasks: task.subtasks?.map((subtask) => ({ ...subtask, status: normalizeGrpcStatus(subtask.status) })),
    created_at: iso(task.created_at),
    updated_at: iso(task.updated_at),
  }));
  const status_counts: Record<string, number> = {};
  for (const task of tasks) status_counts[task.status] = (status_counts[task.status] ?? 0) + 1;
  return { ...data, tasks, status_counts, pending_task_count: status_counts.pending ?? status_counts.submitted ?? 0 };
}

/** An older active snapshot must not undo a terminal event already observed. */
export function snapshotParentState(existing: TaskSummary, incoming: TaskSummary): Pick<TaskSummary, "status" | "updated_at"> {
  const terminal = (status: string) => ["completed", "failed", "cancelled"].includes(status);
  if ((existing.status === "cancelled" && incoming.status === "failed")
    || (terminal(existing.status) && !terminal(incoming.status))
    || (Date.parse(existing.updated_at) > Date.parse(incoming.updated_at)
      && (terminal(existing.status) || !terminal(incoming.status)))) {
    return { status: existing.status, updated_at: existing.updated_at };
  }
  return { status: incoming.status, updated_at: incoming.updated_at };
}

// ── Optimistic rollback ────────────────────────────────────────────────

/**
 * Restore only the exact optimistic mutation this caller started. If an event,
 * snapshot, or newer optimistic action changed either status or timestamp,
 * the rollback is stale and must be a no-op.
 */
export function rollbackOptimisticTaskStatuses(
  tasks: TaskSummary[],
  taskId: string,
  mutation: OptimisticStatusMutation | null | undefined,
  previous: TaskStatusSnapshot,
): TaskSummary[] | null {
  if (!mutation) return null;
  let changed = false;
  const next = tasks.map((task) => {
    if (task.id !== taskId
      || task.status !== mutation.status
      || task.updated_at !== mutation.updated_at) {
      return task;
    }
    changed = true;
    return { ...task, status: previous.status, updated_at: previous.updated_at };
  });
  return changed ? next : null;
}

// ── Content-based event dedupe / replay ───────────────────────────────

function stableEventValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableEventValue);
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      if (source[key] !== undefined) sorted[key] = stableEventValue(source[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Identity of an event independent of arrival time and JSON key insertion
 * order. Repeated same-type events with different payloads stay distinct.
 */
export function taskEventContentKey(
  event: Pick<TaskEvent, "type" | "task_id" | "subtask_id" | "data">,
): string {
  return `${event.type}:${event.task_id}:${event.subtask_id ?? ""}:${JSON.stringify(stableEventValue(event.data ?? {}))}`;
}

export function taskEventReplayKey(
  event: Pick<TaskEvent, "type" | "task_id" | "subtask_id" | "timestamp" | "data">,
): string {
  return `${event.timestamp}|${taskEventContentKey(event)}`;
}

/** Suppress toasts for old/replayed initial-snapshot events; live events stay recent. */
export function shouldToastTaskEvent(
  event: Pick<TaskEvent, "timestamp">,
  now = Date.now(),
): boolean {
  const at = timestampMs(event.timestamp);
  if (at === undefined) return false;
  return at <= now + TOAST_MAX_FUTURE_SKEW_MS && now - at <= TOAST_MAX_EVENT_AGE_MS;
}

// ── Subtask event projection / attempt-aware retry merge ───────────────

function isTruthyFlag(value: unknown): boolean {
  return value === true || value === "true";
}

/** Worker/backend signals that a subtask_failed is an intermediate retry attempt. */
export function isRetryableSubtaskFailure(
  event: Pick<TaskEvent, "type" | "data">,
): boolean {
  if (event.type !== "subtask_failed") return false;
  return isTruthyFlag(event.data?.retry) || isTruthyFlag(event.data?.recoverable);
}

function effectiveSubtaskEventType(event: Pick<TaskEvent, "type" | "data">): string {
  if (event.type === "subtask_retry" || event.type === "subtask_retrying"
    || isRetryableSubtaskFailure(event)) {
    return "subtask_retrying";
  }
  return event.type;
}

function numericAttempt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return undefined;
}

export function getSubtaskAttempt(subtask: SubtaskSummary): number | undefined {
  return (subtask as AttemptAwareSubtask).dispatch_attempt;
}

/** Rank subtask status for comparison -- higher = more advanced. */
export function subtaskStatusRank(status: string): number {
  switch (status) {
    case "completed": return 5;
    case "failed": return 5;
    case "in_progress": return 4;
    case "retrying": return 3;
    case "assigned": return 2;
    case "pending": return 1;
    default: return 0;
  }
}

/** Merge a subtask event into existing subtask list, upserting by subtask_id. */
export function mergeSubtaskEvent(subtasks: SubtaskSummary[], ev: TaskEvent): SubtaskSummary[] {
  const sid = ev.subtask_id;
  if (!sid) return subtasks;

  const statusMap: Record<string, string> = {
    subtask_assigned: "assigned",
    subtask_started: "in_progress",
    subtask_completed: "completed",
    subtask_failed: "failed",
    subtask_retrying: "retrying",
  };
  const effectiveType = effectiveSubtaskEventType(ev);
  const newStatus = statusMap[effectiveType];
  if (!newStatus) return subtasks;

  const data = ev.data ?? {};
  const existing = subtasks.find((s) => s.id === sid);
  if (existing && ignoresLateStart(existing.status, ev.type)) return subtasks;
  // A late failure/retry notification must not downgrade an already completed
  // node. A failed node may recover through retrying/completed.
  if (existing?.status === "completed" && ["retrying", "failed"].includes(newStatus)) return subtasks;
  if (existing?.status === "cancelled" && newStatus !== "completed") return subtasks;

  // Producers use worker_id; older/optimistic snapshots use assigned_worker.
  const workerValue = data.assigned_worker ?? data.worker_id;
  const evWorker = workerValue != null && workerValue !== "" ? String(workerValue) : undefined;
  const evResult = data.result ? String(data.result) : data.summary ? String(data.summary) : undefined;
  const evModifiedFiles = Array.isArray(data.modified_files)
    ? (data.modified_files as Array<Record<string, unknown>>).map((f) => ({
        path: String(f.path ?? f.file_path ?? ""),
        type: String(f.type ?? f.change_type ?? "modify"),
      }))
    : undefined;
  const evRetryCount = data.retry_count != null
    ? Number(data.retry_count)
    : data.retry_attempt != null ? Number(data.retry_attempt) : undefined;
  const evError = data.error ? String(data.error) : undefined;
  const evAttempt = numericAttempt(data.attempt_id);

  if (existing) {
    return subtasks.map((s) => {
      if (s.id !== sid) return s;
      const next: AttemptAwareSubtask = {
        ...s,
        status: newStatus,
        assigned_worker: evWorker ?? s.assigned_worker,
        result: evResult ?? s.result,
        modified_files: evModifiedFiles ?? s.modified_files,
        retry_count: evRetryCount ?? s.retry_count,
        error: newStatus === "retrying" && !evError ? undefined : (evError ?? s.error),
      };
      if (evAttempt !== undefined) next.dispatch_attempt = evAttempt;
      return next;
    });
  }
  const created: AttemptAwareSubtask = {
    id: sid,
    description: String(data.description ?? ""),
    status: newStatus,
    depends_on: (data.depends_on as string[]) ?? [],
    assigned_worker: evWorker,
    result: evResult,
    modified_files: evModifiedFiles,
    retry_count: evRetryCount,
    error: evError,
  };
  if (evAttempt !== undefined) created.dispatch_attempt = evAttempt;
  return [...subtasks, created];
}

/**
 * Progress proves a retrying/pending/assigned node is running again, but a
 * late progress event must never reopen a terminal node or dirty its fields.
 */
export function mergeProgressEvent(subtasks: SubtaskSummary[], ev: TaskEvent): SubtaskSummary[] {
  const sid = ev.subtask_id;
  if (!sid) return subtasks;
  const existing = subtasks.find((s) => s.id === sid);
  if (!existing || TERMINAL_SUBTASK_STATUSES.has(existing.status)) return subtasks;

  const data = ev.data ?? {};
  const valueOrUndefined = <T>(value: unknown, convert: (value: unknown) => T): T | undefined =>
    value != null ? convert(value) : undefined;
  const phase = valueOrUndefined(data.phase, String);
  const percent = valueOrUndefined(data.percent, Number);
  const step_agent = valueOrUndefined(data.step_agent, String);
  const step_status = valueOrUndefined(data.step_status, String);
  const step_index = valueOrUndefined(data.step_index, Number);
  const step_total = valueOrUndefined(data.step_total, Number);
  const step_summary = valueOrUndefined(data.step_summary, String);
  const parallel_group = valueOrUndefined(data.parallel_group, String);
  const parallel_step_count = valueOrUndefined(data.parallel_step_count, Number);
  const workerValue = data.assigned_worker ?? data.worker_id;
  const evWorker = workerValue != null && workerValue !== "" ? String(workerValue) : undefined;
  const evAttempt = numericAttempt(data.attempt_id);
  const recoveredStatus = ["pending", "assigned", "retrying"].includes(existing.status)
    ? "in_progress"
    : existing.status;

  return subtasks.map((s) => {
    if (s.id !== sid) return s;
    const next: AttemptAwareSubtask = {
      ...s,
      status: recoveredStatus,
      assigned_worker: evWorker ?? s.assigned_worker,
      phase: phase ?? s.phase,
      percent: percent ?? s.percent,
      step_agent: step_agent ?? s.step_agent,
      step_status: step_status ?? s.step_status,
      step_index: step_index ?? s.step_index,
      step_total: step_total ?? s.step_total,
      step_summary: step_summary ?? s.step_summary,
      parallel_group: parallel_group ?? s.parallel_group,
      parallel_step_count: parallel_step_count ?? s.parallel_step_count,
    };
    if (evAttempt !== undefined) next.dispatch_attempt = evAttempt;
    return next;
  });
}

/**
 * Authoritative RetrySubtask reset: recreate the node as Pending at the new
 * dispatch attempt and drop every result/progress field from the failed try.
 */
export function resetSubtaskForAuthoritativeRetry(
  subtasks: SubtaskSummary[],
  ev: TaskEvent,
): SubtaskSummary[] {
  const sid = ev.subtask_id;
  if (!sid) return subtasks;
  const attempt = numericAttempt(ev.data?.attempt_id);
  const existing = subtasks.find((s) => s.id === sid);
  if (existing) {
    const previousAttempt = getSubtaskAttempt(existing);
    if (attempt !== undefined && previousAttempt !== undefined && attempt <= previousAttempt) {
      return subtasks;
    }
    if (attempt === undefined && !["failed", "retrying"].includes(existing.status)) return subtasks;
    if (existing.status === "completed" || existing.status === "cancelled") return subtasks;
    return subtasks.map((s) => {
      if (s.id !== sid) return s;
      const next: AttemptAwareSubtask = {
        ...s,
        status: "pending",
        assigned_worker: undefined,
        result: undefined,
        modified_files: undefined,
        retry_count: undefined,
        error: undefined,
        phase: undefined,
        percent: undefined,
        step_agent: undefined,
        step_status: undefined,
        step_index: undefined,
        step_total: undefined,
        step_summary: undefined,
        parallel_group: undefined,
        parallel_step_count: undefined,
      };
      if (attempt !== undefined) next.dispatch_attempt = attempt;
      return next;
    });
  }
  const created: AttemptAwareSubtask = {
    id: sid,
    description: String(ev.data?.description ?? ""),
    status: "pending",
    depends_on: (ev.data?.depends_on as string[]) ?? [],
  };
  if (attempt !== undefined) created.dispatch_attempt = attempt;
  return [...subtasks, created];
}

/**
 * Decide whether a gRPC snapshot row should replace the incrementally
 * maintained subtask. Status rank alone deadlocks explicit retries (failed
 * outranks pending); a higher dispatch attempt or a fresh post-retry snapshot
 * is authoritative and may reset Failed -> Pending.
 */
export function shouldPreferIncomingSubtask(
  task: TaskSummary,
  existing: SubtaskSummary,
  incoming: SubtaskSummary,
): boolean {
  const existingAttempt = getSubtaskAttempt(existing);
  const incomingAttempt = getSubtaskAttempt(incoming);
  if (existingAttempt !== undefined && incomingAttempt !== undefined
    && incomingAttempt > existingAttempt) {
    return true;
  }
  if (subtaskStatusRank(incoming.status) > subtaskStatusRank(existing.status)) return true;
  return Boolean((task as RetryAwareTask).retry_reopened_at)
    && existing.status === "failed"
    && ACTIVE_SUBTASK_STATUSES.has(incoming.status);
}

export function markTaskRetryReopened(task: TaskSummary, timestamp: string): TaskSummary {
  return { ...task, retry_reopened_at: timestamp } as RetryAwareTask;
}

export function clearTaskRetryReopenedMarker(task: TaskSummary): TaskSummary {
  const copy: RetryAwareTask = { ...task };
  delete copy.retry_reopened_at;
  return copy;
}
