/**
 * Pure request/response helpers for the username/password login surface.
 * Network calls receive a fetch implementation so node tests can pin the
 * request shape and every error class without a browser.
 */

export interface AuthStatus {
  authRequired: boolean;
  authenticated: boolean;
}

export interface LoginSession {
  accessToken: string;
  gatewayAccessToken: string;
  /** Lifetime of the short-lived signed Gateway capability, in seconds. */
  gatewayExpiresIn: number;
  /** Absolute Unix-seconds deadline for the Gateway capability, when supplied. */
  gatewayExpiresAt: number | null;
  expiresIn: number;
    expiresAt: number | null;
    username: string;
    /** Generated temporary credentials must be rotated before other APIs work. */
    mustChangePassword?: boolean;
    /** Absolute Unix-seconds deadline for a generated temporary password. */
    temporaryPasswordExpiresAt?: number;
}

export type LoginOutcome =
  | { ok: true; session: LoginSession }
  | { ok: false; code: string; message: string; network?: boolean };

/** Hard ceiling for the unauthenticated status/login requests. */
export const AUTH_REQUEST_TIMEOUT_MS = 10_000;
export const AUTH_STATUS_TIMEOUT_MS = AUTH_REQUEST_TIMEOUT_MS;
export const AUTH_LOGIN_TIMEOUT_MS = AUTH_REQUEST_TIMEOUT_MS;
/** First-login onboarding route for accounts holding generated credentials. */
export const FORCED_PASSWORD_ROUTE_HASH = "#/dashboard/enterprise";

export type AuthOperation = "status" | "login" | "gateway";

/** Raised when an auth probe/login exceeds its deadline (including a stalled body). */
export class AuthTimeoutError extends Error {
  readonly code = "timeout";
  readonly operation: AuthOperation;
  readonly timeoutMs: number;

  constructor(operation: AuthOperation, timeoutMs: number) {
    super(`${operation} request timed out after ${timeoutMs}ms`);
    this.name = "AuthTimeoutError";
    this.operation = operation;
    this.timeoutMs = timeoutMs;
  }
}

export function isAuthTimeoutError(value: unknown): value is AuthTimeoutError {
  return value instanceof AuthTimeoutError
    || (value instanceof Error && value.name === "AuthTimeoutError");
}

export const AUTH_SESSION_EXPIRED_MESSAGE = "会话已过期，请重新登录";
export const GATEWAY_REFRESH_LEAD_MS = 60_000;
export const GATEWAY_REFRESH_MIN_DELAY_MS = 1_000;

export interface GatewayCapability {
  token: string;
  expiresIn: number;
  expiresAt: number | null;
  expiresAtMs: number | null;
}

/** Operator-facing copy for a status probe failure; never exposes raw server details. */
export function authStatusErrorMessage(error: unknown): string {
  if (isAuthTimeoutError(error)) return "检查登录状态超时，请重试";
  return "无法确认登录状态，请检查网络后重试";
}

/** Operator-facing copy for an unexpected login rejection. */
export function authLoginErrorMessage(error: unknown): string {
  if (isAuthTimeoutError(error)) return "登录请求超时，请稍后重试";
  return "登录服务暂时不可用，请稍后重试";
}

/**
 * Race an auth operation against a hard deadline while also aborting its fetch.
 * The timer rejects independently so a transport/mock that ignores AbortSignal
 * (or a response body that stalls after headers) can never hang the form.
 */
export async function withAuthDeadline<T>(
  operation: AuthOperation,
  timeoutMs: number,
  externalSignal: AbortSignal | undefined,
  execute: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : AUTH_REQUEST_TIMEOUT_MS;
  const controller = new AbortController();
  const forwardAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", forwardAbort, { once: true });
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    return await new Promise<T>((resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new AuthTimeoutError(operation, limit));
      }, limit);
      Promise.resolve()
        .then(() => execute(controller.signal))
        .then(resolve, reject);
    });
  } catch (error) {
    if (timedOut) throw new AuthTimeoutError(operation, limit);
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", forwardAbort);
  }
}

/**
 * Convert the backend's Unix-seconds `expires_at` (+ `expires_in` fallback)
 * into an absolute epoch-millisecond deadline for client-side expiry handling.
 */
export function sessionExpiryMs(
  session: Pick<LoginSession, "expiresAt" | "expiresIn">,
  nowMs: number = Date.now(),
): number | null {
  const raw = session.expiresAt;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw >= 1e12 ? raw : raw * 1000;
  }
  if (
    typeof session.expiresIn === "number"
    && Number.isFinite(session.expiresIn)
    && session.expiresIn > 0
  ) {
    return nowMs + session.expiresIn * 1000;
  }
  return null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function parseAuthStatus(value: unknown): AuthStatus | null {
  const root = record(value);
  if (!root || typeof root.auth_required !== "boolean" || typeof root.authenticated !== "boolean") {
    return null;
  }
  return { authRequired: root.auth_required, authenticated: root.authenticated };
}

/** Map the login response (or failure envelope) to a stable UI outcome. */
export function parseLoginResponse(value: unknown, status: number): LoginOutcome {
  const root = record(value);
  if (status === 200) {
    const accessToken = root && typeof root.access_token === "string" ? root.access_token : "";
    const username = root && typeof root.username === "string" ? root.username : "";
    const expiresIn =
      root && typeof root.expires_in === "number" && Number.isFinite(root.expires_in)
        ? root.expires_in
        : 0;
    const gatewayValue = root?.gateway_access_token;
    const gatewayAccessToken =
      typeof gatewayValue === "string" ? gatewayValue : gatewayValue == null ? "" : null;
    const expiresValue = root?.expires_at;
    const expiresAt =
      typeof expiresValue === "number" && Number.isFinite(expiresValue) ? expiresValue : null;
    const gatewayExpiresIn =
      root && typeof root.gateway_expires_in === "number" && Number.isFinite(root.gateway_expires_in)
        ? root.gateway_expires_in
        : 0;
    const gatewayExpiresValue = root?.gateway_expires_at;
    const gatewayExpiresAt =
      typeof gatewayExpiresValue === "number" && Number.isFinite(gatewayExpiresValue)
        ? gatewayExpiresValue
        : null;
    const temporaryExpiresValue = root?.temporary_password_expires_at;
    const temporaryPasswordExpiresAt =
      typeof temporaryExpiresValue === "number"
      && Number.isFinite(temporaryExpiresValue)
      && temporaryExpiresValue > 0
        ? temporaryExpiresValue
        : null;
    if (!accessToken || !username || expiresIn <= 0 || gatewayAccessToken === null) {
      return { ok: false, code: "malformed_response", message: "登录服务返回了无效的会话，请重试" };
    }
    return {
      ok: true,
      session: {
        accessToken,
        gatewayAccessToken,
        gatewayExpiresIn,
        gatewayExpiresAt,
        expiresIn,
        expiresAt,
        username,
        ...(root?.must_change_password === true ? { mustChangePassword: true } : {}),
        ...(temporaryPasswordExpiresAt !== null ? { temporaryPasswordExpiresAt } : {}),
      },
    };
  }
  const error = record(root?.error);
  const backendCode =
    typeof error?.code === "string"
      ? error.code
      : typeof root?.error === "string"
        ? root.error
        : "";
  if (status === 401 || backendCode === "invalid_credentials") {
    return { ok: false, code: "invalid_credentials", message: "用户名或密码错误，请检查后重试" };
  }
  if (status === 429) {
    return { ok: false, code: "too_many_attempts", message: "尝试次数过多，请稍后再试" };
  }
  if (status === 503 && backendCode === "auth_not_configured") {
    return {
      ok: false,
      code: "auth_not_configured",
      message: "Dashboard 尚未配置登录用户名和密码，请联系管理员",
    };
  }
  if (status === 400) {
    return { ok: false, code: "invalid_request", message: "请输入有效的用户名和密码" };
  }
  return { ok: false, code: "login_unavailable", message: "登录服务暂时不可用，请稍后重试" };
}

/** Parse the response of `POST /dashboard/api/auth/gateway-token`. */
export function parseGatewayCapabilityResponse(value: unknown): GatewayCapability | null {
  const root = record(value);
  const token = root && typeof root.gateway_access_token === "string" ? root.gateway_access_token : "";
  const expiresIn =
    root && typeof root.expires_in === "number" && Number.isFinite(root.expires_in)
      ? root.expires_in
      : 0;
  const rawExpires = root?.expires_at;
  const expiresAt =
    typeof rawExpires === "number" && Number.isFinite(rawExpires) && rawExpires > 0
      ? rawExpires
      : null;
  if (!token || expiresIn <= 0) return null;
  const expiresAtMs = sessionExpiryMs({ expiresAt, expiresIn });
  return { token, expiresIn, expiresAt, expiresAtMs };
}

/**
 * Exchange the long-lived Dashboard session for a fresh short-lived Gateway
 * capability. The static service credential is never sent to the browser.
 */
export async function fetchGatewayCapability(
  fetchImpl: typeof fetch,
  sessionToken: string,
  signal?: AbortSignal,
  timeoutMs: number = AUTH_LOGIN_TIMEOUT_MS,
): Promise<GatewayCapability | null> {
  if (!sessionToken) return null;
  return withAuthDeadline("gateway", timeoutMs, signal, async (requestSignal) => {
    const response = await fetchImpl("/dashboard/api/auth/gateway-token", {
      method: "POST",
      headers: { Accept: "application/json", Authorization: `Bearer ${sessionToken}` },
      cache: "no-store",
      signal: requestSignal,
    });
    if (!response.ok) return null;
    return parseGatewayCapabilityResponse(await response.json());
  });
}

/**
 * Delay until the next refresh. Refresh one minute before expiry (clamped to a
 * minimum of one second), and never schedule after the capability has expired.
 */
export function gatewayRefreshDelayMs(
  expiresAtMs: number | null,
  nowMs: number = Date.now(),
): number | null {
  if (expiresAtMs === null || !Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) return null;
  return Math.max(
    GATEWAY_REFRESH_MIN_DELAY_MS,
    Math.min(expiresAtMs - nowMs - GATEWAY_REFRESH_LEAD_MS, 2_147_483_647),
  );
}

/**
 * Best-effort server-side revocation on explicit logout. The caller clears
 * local state immediately; `keepalive` lets the browser finish the small POST
 * even if the tab navigates away. Static service tokens are never sent here.
 */
export async function revokeSession(
  fetchImpl: typeof fetch,
  sessionToken: string,
  gatewayToken: string | null,
): Promise<void> {
  if (!sessionToken) return;
  try {
    await fetchImpl("/dashboard/api/auth/logout", {
      method: "POST",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${sessionToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(
        gatewayToken && gatewayToken.startsWith("ugw1.")
          ? { gateway_access_token: gatewayToken }
          : {},
      ),
      cache: "no-store",
      keepalive: true,
    });
  } catch {
    /* best effort: closing the browser must never be blocked by the network */
  }
}

/** Read whether login is required and whether the stored bearer is accepted. */
export async function fetchAuthStatus(
  fetchImpl: typeof fetch,
  token?: string | null,
  signal?: AbortSignal,
  timeoutMs: number = AUTH_STATUS_TIMEOUT_MS,
): Promise<AuthStatus> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  return withAuthDeadline("status", timeoutMs, signal, async (requestSignal) => {
    const response = await fetchImpl("/dashboard/api/auth/status", {
      headers,
      cache: "no-store",
      signal: requestSignal,
    });
    if (!response.ok) throw new Error(`auth status HTTP ${response.status}`);
    const parsed = parseAuthStatus(await response.json());
    if (!parsed) throw new Error("invalid auth status response");
    return parsed;
  });
}

/** Submit one username/password login to the Dashboard API. */
export async function loginWithCredentials(
  fetchImpl: typeof fetch,
  username: string,
  password: string,
  signal?: AbortSignal,
  timeoutMs: number = AUTH_LOGIN_TIMEOUT_MS,
): Promise<LoginOutcome> {
  const name = username.trim();
  if (!name || !password) {
    return { ok: false, code: "missing_fields", message: "请输入用户名和密码" };
  }
  try {
    return await withAuthDeadline("login", timeoutMs, signal, async (requestSignal) => {
      let response: Response;
      try {
        response = await fetchImpl("/dashboard/api/auth/login", {
          method: "POST",
          headers: { Accept: "application/json", "Content-Type": "application/json" },
          body: JSON.stringify({ username: name, password }),
          cache: "no-store",
          signal: requestSignal,
        });
      } catch {
        return {
          ok: false,
          code: "network_error",
          network: true,
          message: "无法连接 Dashboard 登录服务，请确认后端已启动",
        };
      }
      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      return parseLoginResponse(payload, response.status);
    });
  } catch (error) {
    if (isAuthTimeoutError(error)) {
      return {
        ok: false,
        code: "timeout",
        network: true,
        message: "登录服务响应超时，请稍后重试",
      };
    }
    return {
      ok: false,
      code: "network_error",
      network: true,
      message: "无法连接 Dashboard 登录服务，请确认后端已启动",
    };
  }
}
