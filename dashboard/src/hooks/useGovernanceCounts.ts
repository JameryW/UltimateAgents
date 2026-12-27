import { useEffect, useRef, useState } from "react";
import {
  APPROVAL_MAX_LIMIT,
  approvalPageIsFull,
  fetchApprovals,
} from "@/lib/approvalApi";
import {
  ATTENTION_MAX_LIMIT,
  beginGuardedRead,
  createReadGuard,
  fetchAttention,
  guardedReadIsCurrent,
  type ReadGuard,
} from "@/lib/attentionApi";
import {
  countAttention,
  countPendingApprovals,
  shouldPollCounts,
  type GovernanceCounts,
} from "@/lib/governanceCounts";

/** 20s: a human queue does not move faster than people do, and this runs forever. */
export const DEFAULT_COUNT_INTERVAL_MS = 20_000;

/** Never poll faster than this, whatever a caller asks for. */
const MIN_INTERVAL_MS = 5_000;

export interface UseGovernanceCountsOptions {
  /** Poll only while the backend is reachable; an offline shell shows nothing. */
  connected?: boolean;
  intervalMs?: number;
}

/**
 * The two numbers a person must not have to go looking for.
 *
 * Returns `null` when either read failed — the footer then shows nothing rather
 * than a confident `0`. Both calls are cheap list reads against the local bridge,
 * and the panels keep their own fetch loops; this hook never mutates anything.
 */
export function useGovernanceCounts(
  options: UseGovernanceCountsOptions = {},
): GovernanceCounts | null {
  const { connected = true, intervalMs = DEFAULT_COUNT_INTERVAL_MS } = options;
  const [counts, setCounts] = useState<GovernanceCounts | null>(null);
  const guardRef = useRef<ReadGuard>(createReadGuard());

  useEffect(() => {
    // No synchronous setState here: while disconnected the derived return value
    // below is already `null`, so the effect can simply not run.
    if (!shouldPollCounts(connected)) return;
    let cancelled = false;
    const guard = guardRef.current;

    const poll = async (): Promise<void> => {
      const ticket = beginGuardedRead(guard);
      const [attention, approvals] = await Promise.all([
        fetchAttention(ATTENTION_MAX_LIMIT),
        fetchApprovals("pending", APPROVAL_MAX_LIMIT),
      ]);
      if (cancelled || !guardedReadIsCurrent(guard, ticket)) return;
      if (!attention.ok || !approvals.ok) {
        setCounts(null);
        return;
      }
      // A full page carries no proof it is the whole queue. The footer is an
      // at-a-glance "what needs me" signal, so an unknown count is shown as
      // nothing rather than as a confident lower bound.
      if (
        attention.data.possiblyTruncated ||
        approvalPageIsFull(approvals.data.length, APPROVAL_MAX_LIMIT)
      ) {
        setCounts(null);
        return;
      }
      setCounts({
        attention: countAttention(attention.data),
        approvals: countPendingApprovals(approvals.data),
      });
    };

    void poll();
    const timer = window.setInterval(
      () => void poll(),
      Math.max(MIN_INTERVAL_MS, intervalMs),
    );
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      // Drop this connection's snapshot. The render return below is already
      // gated by `connected`; clearing on cleanup also guarantees a later
      // reconnect cannot briefly show counts from before the disconnect while
      // the fresh poll is still in flight.
      setCounts(null);
    };
  }, [connected, intervalMs]);

  // Gate on the current connection as well as the cleanup clear above, so a
  // disconnect render never exposes the previous snapshot.
  return shouldPollCounts(connected) ? counts : null;
}
