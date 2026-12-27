import { useState, useCallback, useRef } from "react";
import {
  applyTaskLifecycleStatus,
  clearTaskRetryReopenedMarker,
  getSubtaskAttempt,
  ignoresLateStart,
  isRetryableSubtaskFailure,
  markTaskRetryReopened,
  mergeProgressEvent,
  mergeSubtaskEvent,
  normalizeTaskSnapshot,
  resetSubtaskForAuthoritativeRetry,
  restoreCancelledTasks,
  retryParentState,
  rollbackOptimisticTaskStatuses,
  shouldPreferIncomingSubtask,
  snapshotParentState,
  taskEventContentKey,
} from "@/lib/taskSnapshots";
import type { AttemptAwareSubtask, OptimisticStatusMutation, TaskStatusSnapshot } from "@/lib/taskSnapshots";
import type {
  TaskEvent,
  HealthData,
  WorkersData,
  TasksData,
  TaskSummary,
  SubtaskSummary,
  SchedulerData,
  DashboardEvent,
  MetricsSnapshot,
  AlertEvent,
} from "@/types/dashboard";

/** #12: Maximum number of task entries to keep in interactionLog.
 *  Oldest entries are evicted when this limit is exceeded. */
const INTERACTION_LOG_MAX_ENTRIES = 50;

/** Maximum number of events retained per task in interactionLog. */
const INTERACTION_LOG_MAX_EVENTS_PER_TASK = 500;

/** Maximum number of events retained in the global eventLog. */
const EVENT_LOG_MAX_ENTRIES = 200;

/** Dedup window in ms — events with the same key within this window are dropped. */
const DEDUP_WINDOW_MS = 5000;

function dashboardEventKey(ev: DashboardEvent): string {
  const taskId = typeof ev.details?.task_id === "string" ? ev.details.task_id : "";
  const subtaskId = typeof ev.details?.subtask_id === "string" ? ev.details.subtask_id : "";
  return `${ev.timestamp}|${ev.type}|${taskId}|${subtaskId}`;
}

function mergeEventLogs(incoming: DashboardEvent[], existing: DashboardEvent[]): DashboardEvent[] {
  const combined = [...existing, ...incoming];
  combined.sort((a, b) => (Date.parse(b.timestamp) || 0) - (Date.parse(a.timestamp) || 0));
  const seen = new Set<string>();
  const merged: DashboardEvent[] = [];
  for (const ev of combined) {
    const key = dashboardEventKey(ev);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(ev);
    if (merged.length >= EVENT_LOG_MAX_ENTRIES) break;
  }
  return merged;
}

export function useDashboard() {
  const [health, setHealth] = useState<HealthData>({
    available: false,
    status: "unavailable",
    components: [],
  });
  const [workers, setWorkers] = useState<WorkersData>({
    available: false,
    workers: [],
    total: 0,
    available_count: 0,
  });
  const [tasks, setTasks] = useState<TasksData>({
    available: false,
    tasks: [],
    total: 0,
    status_counts: {},
    pending_task_count: 0,
  });
  const [scheduler, setScheduler] = useState<SchedulerData>({
    available: false,
    is_running: false,
    night_window: null,
    jobs: [],
    execution_history: [],
  });
  const [eventLog, setEventLog] = useState<DashboardEvent[]>([]);
  const [interactionLog, setInteractionLog] = useState<
    Record<string, TaskEvent[]>
  >({});
  const [needsSync, setNeedsSync] = useState(false);
  /** #6: Track errors from fetchInitial so callers can surface them in the UI. */
  const [fetchErrors, setFetchErrors] = useState<Record<string, string>>({});
  const [metrics, setMetrics] = useState<MetricsSnapshot | null>(null);
  const [activeAlerts, setActiveAlerts] = useState<AlertEvent[]>([]);
  const [resolvedAlertTypes, setResolvedAlertTypes] = useState<string[]>([]);
  /** Dedup: Map<dedupKey, timestamp> — events within DEDUP_WINDOW_MS are dropped. */
  const dedupRef = useRef<Map<string, number>>(new Map());

  // Handle WatchDashboard snapshot -- merge with existing state to avoid overwriting
  // fresher gRPC-Web incremental updates with stale snapshot data.
  const handleSnapshot = useCallback((data: {
    health?: HealthData;
    workers?: WorkersData;
    scheduler?: SchedulerData;
    events?: DashboardEvent[];
    metrics?: MetricsSnapshot;
    alert_events?: AlertEvent[];
    alert_resolved?: string[];
  }) => {
    if (data.health?.available) setHealth(data.health);
    if (data.workers?.available) setWorkers(data.workers);
    if (data.scheduler?.available) setScheduler(data.scheduler);
    if (data.events && data.events.length > 0) {
      setEventLog((prev) => mergeEventLogs(data.events!, prev));
    }
    if (data.metrics) setMetrics(data.metrics);
    if (data.alert_events && data.alert_events.length > 0) {
      setActiveAlerts(prev => [...prev, ...data.alert_events!].slice(-50));
    }
    if (data.alert_resolved && data.alert_resolved.length > 0) {
      setResolvedAlertTypes(data.alert_resolved);
      setActiveAlerts(prev => prev.filter(a => !data.alert_resolved!.includes(a.alert_type)));
    }
  }, []);

  // Handle SSE/gRPC-Web real-time task event (with dedup)
  const handleTaskEvent = useCallback((ev: TaskEvent) => {
    // ── Dedup: drop events we've already processed within the window ──
    // Content-based rather than timestamp-based: the same event can arrive
    // through WatchTask, WatchDashboard, and SSE with different receipt
    // times, while two same-type events with distinct payloads are real state.
    const key = taskEventContentKey(ev);
    const now = Date.now();
    const seen = dedupRef.current.get(key);
    if (seen !== undefined && now - seen < DEDUP_WINDOW_MS) {
      return; // duplicate — skip
    }
    dedupRef.current.set(key, now);
    // Prune old entries periodically (every 100 events)
    if (dedupRef.current.size > 200) {
      for (const [k, t] of dedupRef.current) {
        if (now - t > DEDUP_WINDOW_MS) dedupRef.current.delete(k);
      }
    }

    const tid = ev.task_id;
    setInteractionLog((prev) => {
      const nextEvents = [...(prev[tid] ?? []), ev].slice(-INTERACTION_LOG_MAX_EVENTS_PER_TASK);
      const updated = {
        ...prev,
        [tid]: nextEvents,
      };
      // #12: LRU eviction -- keep max INTERACTION_LOG_MAX_ENTRIES task entries.
      // Evict oldest (by first event timestamp) when exceeded.
      const keys = Object.keys(updated);
      if (keys.length > INTERACTION_LOG_MAX_ENTRIES) {
        // Sort by the timestamp of the first event in each entry
        const sorted = keys.sort((a, b) => {
          const ta = updated[a]?.[0]?.timestamp ?? "";
          const tb = updated[b]?.[0]?.timestamp ?? "";
          return ta.localeCompare(tb);
        });
        const toEvict = sorted.slice(0, keys.length - INTERACTION_LOG_MAX_ENTRIES);
        for (const k of toEvict) delete updated[k];
      }
      return updated;
    });
    // Also prepend to event log
    setEventLog((prev) => [
      {
        timestamp: ev.timestamp,
        type: ev.type,
        details: {
          task_id: ev.task_id,
          ...(ev.subtask_id ? { subtask_id: ev.subtask_id } : {}),
          ...ev.data,
        },
      },
      ...prev.slice(0, EVENT_LOG_MAX_ENTRIES - 1), // keep max 200
    ]);

    switch (ev.type) {
      // -- Sync recovery --
      case "sync_required": {
        // Broadcast lag detected -- caller should do a full listTasks re-sync.
        // We don't have listTasks here, so set a flag for App.tsx to act on.
        setNeedsSync(true);
        break;
      }

      // -- Task lifecycle --
      case "task_submitted": {
        setTasks((prev) => {
          if (prev.tasks.some((t) => t.id === tid)) return prev;
          const rawSubtasks = ev.data.subtasks as Array<Record<string, unknown>> | undefined;
          const subtasks: SubtaskSummary[] = rawSubtasks?.map((s) => ({
            id: String(s.id ?? ""),
            description: String(s.description ?? ""),
            status: String(s.status ?? "pending"),
            depends_on: (s.depends_on as string[]) ?? [],
            assigned_worker: s.assigned_worker ? String(s.assigned_worker) : undefined,
            result: s.result ? String(s.result) : undefined,
            modified_files: Array.isArray(s.modified_files)
              ? (s.modified_files as Array<Record<string, unknown>>).map((f) => ({
                  path: String(f.path ?? f.file_path ?? ""),
                  type: String(f.type ?? f.change_type ?? "modify"),
                }))
              : undefined,
            retry_count: s.retry_count != null ? Number(s.retry_count) : undefined,
            error: s.error ? String(s.error) : undefined,
          })) ?? [];
          const tasks = [
            {
              id: tid,
              description: String(ev.data.description ?? ""),
              // #6: Use ev.data.status first, fallback to "submitted" (not "in_progress")
              status: String(ev.data.status ?? "submitted"),
              project_id: String(ev.data.project_id ?? ""),
              subtask_count: subtasks.length || Number(ev.data.subtask_count ?? 0),
              subtasks: subtasks.length > 0 ? subtasks : undefined,
              created_at: ev.timestamp,
              updated_at: ev.timestamp,
            },
            ...prev.tasks,
          ];
          const status_counts = recountStatus(tasks);
          return {
            ...prev,
            tasks,
            total: totalFromStatusCounts(status_counts),
            status_counts,
            pending_task_count: status_counts.pending ?? status_counts.submitted ?? 0,
          };
        });
        break;
      }
      case "task_failed":
      case "task_cancelled":
      case "task_completed":
      case "task_paused":
      case "task_resumed": {
        setTasks((prev) => {
          let changed = false;
          const tasks = prev.tasks.map((t) => {
            if (t.id !== tid) return t;
            const nextStatus = applyTaskLifecycleStatus(t, ev.type, ev.timestamp);
            if (!nextStatus) return t;
            changed = true;
            const updated = { ...t, ...nextStatus };
            return ev.type === "task_resumed" && t.status === "failed"
              ? markTaskRetryReopened(updated, ev.timestamp)
              : clearTaskRetryReopenedMarker(updated);
          });
          if (!changed) return prev;
          const status_counts = recountStatus(tasks);
          return { ...prev, tasks, status_counts, pending_task_count: status_counts.pending ?? status_counts.submitted ?? 0 };
        });
        break;
      }

      // -- Subtask lifecycle --
      case "subtask_assigned":
      case "subtask_started": {
        setTasks((prev) => {
          const tasks = prev.tasks.map((t) => {
            if (t.id !== tid || ignoresLateStart(t.status, ev.type)) return t;
            const subtasks = mergeSubtaskEvent(t.subtasks ?? [], ev);
            return { ...t, status: "in_progress" as const, subtasks, subtask_count: subtasks.length, updated_at: ev.timestamp };
          });
          const status_counts = recountStatus(tasks);
          return { ...prev, tasks, status_counts, pending_task_count: status_counts.pending ?? status_counts.submitted ?? 0 };
        });
        break;
      }
      case "subtask_completed": {
        setTasks((prev) => ({
          ...prev,
          tasks: prev.tasks.map((t) => {
            if (t.id !== tid) return t;
            const subtasks = mergeSubtaskEvent(t.subtasks ?? [], ev);
            return { ...t, subtasks, subtask_count: subtasks.length, updated_at: ev.timestamp };
          }),
        }));
        break;
      }
      case "subtask_failed": {
        setTasks((prev) => {
          const tasks = prev.tasks.map((t) => {
            if (t.id !== tid) return t;
            const subtasks = mergeSubtaskEvent(t.subtasks ?? [], ev);
            // A retryable attempt failure is progress, not a terminal parent
            // failure. Reopen a parent a previously misclassified stream
            // marked failed, while paused/cancelled/completed stay protected.
            if (isRetryableSubtaskFailure(ev)) {
              return {
                ...t,
                ...retryParentState(t, ev.timestamp),
                subtasks,
                subtask_count: subtasks.length,
              };
            }
            const taskFailed = ev.data.recoverable === "false" || ev.data.recoverable === false;
            if (!taskFailed) {
              return { ...t, subtasks, subtask_count: subtasks.length, updated_at: ev.timestamp };
            }
            const nextStatus = applyTaskLifecycleStatus(t, "task_failed", ev.timestamp);
            return {
              ...t,
              ...(nextStatus ?? {}),
              subtasks,
              subtask_count: subtasks.length,
            };
          });
          const status_counts = recountStatus(tasks);
          return { ...prev, tasks, status_counts, pending_task_count: status_counts.pending ?? status_counts.submitted ?? 0 };
        });
        break;
      }
      case "subtask_retry":
      case "subtask_retrying": {
        setTasks((prev) => {
          const tasks = prev.tasks.map((t) => {
            if (t.id !== tid) return t;
            const subtasks = mergeSubtaskEvent(t.subtasks ?? [], ev);
            return { ...t, ...retryParentState(t, ev.timestamp), subtasks, subtask_count: subtasks.length };
          });
          const status_counts = recountStatus(tasks);
          return { ...prev, tasks, status_counts, pending_task_count: status_counts.pending ?? status_counts.submitted ?? 0 };
        });
        break;
      }
      case "subtask_retried": {
        setTasks((prev) => {
          const tasks = prev.tasks.map((t) => {
            if (t.id !== tid) return t;
            const subtasks = resetSubtaskForAuthoritativeRetry(t.subtasks ?? [], ev).map((s) => ({ ...s }));
            return {
              ...clearTaskRetryReopenedMarker({ ...t, ...retryParentState(t, ev.timestamp) }),
              subtasks,
              subtask_count: subtasks.length,
            };
          });
          const status_counts = recountStatus(tasks);
          return { ...prev, tasks, status_counts, pending_task_count: status_counts.pending ?? status_counts.submitted ?? 0 };
        });
        break;
      }
      case "subtask_progress": {
        // Progress refreshes phase/percent/step_* fields. A retrying node
        // proves it is running again; terminal nodes stay untouched.
        setTasks((prev) => ({
          ...prev,
          tasks: prev.tasks.map((t) => {
            if (t.id !== tid) return t;
            const subtasks = mergeProgressEvent(t.subtasks ?? [], ev);
            return subtasks === t.subtasks ? t : { ...t, subtasks };
          }),
        }));
        break;
      }
    }
  }, []);

  /** Merge task list from gRPC-Web into state -- field-level merge preserving incremental subtask updates. */
  const mergeGrpcTasks = useCallback((data: TasksData) => {
    setTasks((prev) => {
      if (!data.available) return prev;
      const merged = [...prev.tasks];
      for (const t of normalizeTaskSnapshot(data).tasks) {
        const idx = merged.findIndex((m) => m.id === t.id);
        if (idx >= 0) {
          const existing = merged[idx]!;
          // Deep-merge subtasks. Status rank is terminal-biased; explicit
          // retry attempts (higher dispatch attempt / fresh reopened task)
          // are allowed to reset Failed -> Pending.
          let subtasks = t.subtasks;
          if (existing.subtasks && t.subtasks) {
            subtasks = t.subtasks.map((gs) => {
              const es = existing.subtasks!.find((s) => s.id === gs.id);
              if (es) {
                if (!shouldPreferIncomingSubtask(existing, es, gs)) return es;
                const next: AttemptAwareSubtask = { ...gs };
                const knownAttempt = getSubtaskAttempt(es);
                if (knownAttempt !== undefined && getSubtaskAttempt(gs) === undefined) {
                  next.dispatch_attempt = knownAttempt;
                }
                return next;
              }
              return gs;
            });
            // Keep subtasks from existing that aren't in gRPC response
            for (const es of existing.subtasks) {
              if (!subtasks.some((s) => s.id === es.id)) subtasks.push(es);
            }
          } else if (existing.subtasks && !t.subtasks) {
            // gRPC response has no subtasks -- keep existing
            subtasks = existing.subtasks;
          }
          let nextTask: TaskSummary = {
            ...existing,
            ...t,
            ...snapshotParentState(existing, t),
            subtasks,
          };
          // The marker is only needed until a full snapshot with subtasks
          // reconciles Failed -> Pending; empty-subtask periodic snapshots
          // must not consume it.
          if (t.subtasks && t.subtasks.length > 0) {
            nextTask = clearTaskRetryReopenedMarker(nextTask);
          }
          merged[idx] = nextTask;
        } else {
          merged.push(t);
        }
      }
      // #15: Derive total from status_counts for consistency
      const status_counts = recountStatus(merged);
      // ponytail: F67 — a successful merge means tasks ARE available; without
      // this the "Unavailable" badge stayed stuck even after a sync-driven
      // merge delivered the list (prev.available was never touched).
      return {
        ...prev,
        tasks: merged,
        total: totalFromStatusCounts(status_counts),
        status_counts,
        pending_task_count: status_counts.pending ?? status_counts.submitted ?? 0,
        available: true,
      };
    });
  }, []);

  // Fetch initial data via gRPC-Web; optionally skip tasks (WatchTask stream will provide them)
  // #6: Track errors instead of silently swallowing them; expose via fetchErrors state.
  // All requests run in parallel for faster initial load.
  const fetchInitial = useCallback(async (opts?: {
    skipTasks?: boolean;
    fetchWorkers?: () => Promise<WorkersData>;
    fetchScheduler?: () => Promise<SchedulerData>;
    fetchEvents?: (taskId?: string, limit?: number) => Promise<{ available: boolean; events: DashboardEvent[]; total: number }>;
    fetchTasks?: () => Promise<TasksData>;
  }): Promise<Record<string, string>> => {
    const errors: Record<string, string> = {};
    let initialTasks: TasksData | undefined;
    let initialEvents: DashboardEvent[] = [];
    const results = await Promise.allSettled([
      opts?.fetchWorkers?.().then((w) => { setWorkers(w); }).catch((e) => { errors["workers"] = String(e); }) ?? Promise.resolve(),
      opts?.skipTasks
        ? Promise.resolve()
        : opts?.fetchTasks?.().then((t) => { initialTasks = t; mergeGrpcTasks(t); }).catch((e) => { errors["tasks"] = String(e); }) ?? Promise.resolve(),
      opts?.fetchScheduler?.().then((s) => { setScheduler(s); }).catch((e) => { errors["scheduler"] = String(e); }) ?? Promise.resolve(),
      opts?.fetchEvents?.().then((e) => { initialEvents = e.events; setEventLog(e.events); }).catch((e) => { errors["events"] = String(e); }) ?? Promise.resolve(),
    ]);
    // results are handled via .then/.catch above; Promise.allSettled just waits for all
    void results;
    if (initialTasks && initialEvents.some((event) => event.type === "task_cancelled")) {
      mergeGrpcTasks(restoreCancelledTasks(normalizeTaskSnapshot(initialTasks), initialEvents));
    }
    setFetchErrors(errors);
    return errors;
  }, [mergeGrpcTasks]);

  /** Optimistic insert: add a task before SSE/gRPC event arrives. */
  const optimisticAddTask = useCallback((taskId: string, description: string, projectId: string, subtaskCount: number, subtasks?: SubtaskSummary[]) => {
    setTasks((prev) => {
      if (prev.tasks.some((t) => t.id === taskId)) return prev;
      const newTask: TaskSummary = {
        id: taskId,
        description,
        status: "in_progress",
        project_id: projectId,
        subtask_count: subtaskCount,
        subtasks,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      const tasks = [newTask, ...prev.tasks];
      const status_counts = recountStatus(tasks);
      return {
        ...prev,
        tasks,
        total: totalFromStatusCounts(status_counts),
        status_counts,
        pending_task_count: status_counts.pending ?? status_counts.submitted ?? 0,
      };
    });
  }, []);

  /** #13: Optimistic status update -- immediately update task status before
   *  SSE/gRPC event confirms it. Returns the exact mutation stamp so rollback
   *  can verify it is still undoing its own optimistic write. */
  const optimisticStatusUpdate = useCallback((taskId: string, newStatus: string): OptimisticStatusMutation => {
    const mutation: OptimisticStatusMutation = {
      status: newStatus,
      updated_at: new Date().toISOString(),
    };
    setTasks((prev) => {
      let changed = false;
      const tasks = prev.tasks.map((t) =>
        t.id === taskId
          ? (() => { changed = true; return { ...t, status: newStatus, updated_at: mutation.updated_at }; })()
          : t
      );
      if (!changed) return prev;
      const status_counts = recountStatus(tasks);
      return {
        ...prev,
        tasks,
        status_counts,
        pending_task_count: status_counts.pending ?? status_counts.submitted ?? 0,
      };
    });
    return mutation;
  }, []);

  /** Undo an optimistic update only while the task still carries this exact
   *  status + timestamp. Any intervening event/snapshot/action wins. */
  const rollbackOptimisticStatusUpdate = useCallback((
    taskId: string,
    mutation: OptimisticStatusMutation | null | undefined,
    previous: TaskStatusSnapshot,
  ) => {
    setTasks((prev) => {
      const tasks = rollbackOptimisticTaskStatuses(prev.tasks, taskId, mutation, previous);
      if (!tasks) return prev;
      const status_counts = recountStatus(tasks);
      return {
        ...prev,
        tasks,
        status_counts,
        pending_task_count: status_counts.pending ?? status_counts.submitted ?? 0,
      };
    });
  }, []);

  /** Drop all operator-visible data when a session ends or changes. */
  const reset = useCallback(() => {
    setHealth({ available: false, status: "unavailable", components: [] });
    setWorkers({ available: false, workers: [], total: 0, available_count: 0 });
    setTasks({
      available: false,
      tasks: [],
      total: 0,
      status_counts: {},
      pending_task_count: 0,
    });
    setScheduler({
      available: false,
      is_running: false,
      night_window: null,
      jobs: [],
      execution_history: [],
    });
    setEventLog([]);
    setInteractionLog({});
    setNeedsSync(false);
    setFetchErrors({});
    setMetrics(null);
    setActiveAlerts([]);
    setResolvedAlertTypes([]);
    dedupRef.current.clear();
  }, []);

  return {
    health,
    workers,
    tasks,
    scheduler,
    eventLog,
    interactionLog,
    metrics,
    activeAlerts,
    resolvedAlertTypes,
    needsSync,
    setNeedsSync,
    fetchErrors,
    handleSnapshot,
    handleTaskEvent,
    mergeGrpcTasks,
    fetchInitial,
    optimisticAddTask,
    optimisticStatusUpdate,
    rollbackOptimisticStatusUpdate,
    reset,
  };
}

/** Recompute status_counts from a task list.
 *  #15: Also returns total as the sum of status_counts for consistency. */
function recountStatus(tasks: TaskSummary[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const t of tasks) counts[t.status] = (counts[t.status] || 0) + 1;
  return counts;
}

/** #15: Derive total from status_counts to avoid inconsistency
 *  between merged.length total and status_counts total. */
function totalFromStatusCounts(counts: Record<string, number>): number {
  let total = 0;
  for (const v of Object.values(counts)) total += v;
  return total;
}
