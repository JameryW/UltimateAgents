/** Pure transport helpers shared by the dashboard stream hook and its tests. */

export const DASHBOARD_RETRY_INTERVALS_MS = [1000, 2000, 4000, 8000, 16000, 30000, 60000] as const;
export const DASHBOARD_MAX_RETRY_INTERVAL_MS = 60000;
export const DASHBOARD_SSE_FALLBACK_THRESHOLD = 5;
export const DASHBOARD_SSE_RETRY_GRPC_AFTER = 2;
export const DASHBOARD_STREAM_TICKET_URL = "/dashboard/api/stream/ticket";
export const DASHBOARD_STREAM_URL = "/dashboard/api/stream";

export interface DashboardReconnectState {
  retryCount: number;
  grpcFailures: number;
  sseFailures: number;
}

export interface DashboardReconnectPlan {
  delayMs: number;
  target: "grpc" | "sse";
  state: DashboardReconnectState;
}

/**
 * Count transport-level failure cycles. An SSE `open` is not a recovery: only
 * a successful gRPC header resets sseFailures. Therefore open→error loops
 * still reach the gRPC retry threshold instead of looping SSE forever.
 */
export function planDashboardReconnect(
  current: DashboardReconnectState,
  failure: "grpc" | "sse",
): DashboardReconnectPlan {
  const delayMs = DASHBOARD_RETRY_INTERVALS_MS[current.retryCount] ?? DASHBOARD_MAX_RETRY_INTERVAL_MS;
  let grpcFailures = current.grpcFailures;
  let sseFailures = current.sseFailures;
  let target: "grpc" | "sse";

  if (failure === "grpc") {
    grpcFailures += 1;
    target = grpcFailures >= DASHBOARD_SSE_FALLBACK_THRESHOLD ? "sse" : "grpc";
  } else {
    sseFailures += 1;
    if (sseFailures >= DASHBOARD_SSE_RETRY_GRPC_AFTER) {
      // Give gRPC a fresh, bounded failure budget after repeated SSE errors.
      grpcFailures = 0;
      sseFailures = 0;
      target = "grpc";
    } else {
      target = grpcFailures >= DASHBOARD_SSE_FALLBACK_THRESHOLD ? "sse" : "grpc";
    }
  }

  return {
    delayMs,
    target,
    state: { retryCount: current.retryCount + 1, grpcFailures, sseFailures },
  };
}

export function dashboardStreamUrl(ticket: string): string {
  return `${DASHBOARD_STREAM_URL}?ticket=${encodeURIComponent(ticket)}`;
}

/**
 * Exchange the stored Dashboard bearer for a short-lived, single-use SSE
 * ticket. The long-lived session token is sent only in the POST header and
 * never appears in a URL.
 */
export async function fetchDashboardStreamTicket(
  fetchImpl: typeof fetch,
  token: string | null,
  signal?: AbortSignal,
): Promise<string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetchImpl(DASHBOARD_STREAM_TICKET_URL, {
    method: "POST",
    headers,
    signal,
  });
  if (!response.ok) {
    throw new Error(`SSE ticket request failed (${response.status})`);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error("SSE ticket response was not JSON");
  }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("SSE ticket response was malformed");
  }
  const ticket = (payload as { ticket?: unknown }).ticket;
  if (typeof ticket !== "string" || !ticket.trim()) {
    throw new Error("SSE ticket response did not include a ticket");
  }
  return ticket;
}
