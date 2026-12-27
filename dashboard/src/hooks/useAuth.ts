import { useState, useEffect, useCallback, useRef } from "react";
import {
  AUTH_SESSION_UPDATED_EVENT,
  clearStoredSession,
  getGatewayToken,
  getStoredGatewayExpiry,
  getStoredSessionExpiry,
  getStoredToken,
  isDirectorySessionToken,
  storeGatewayCapability,
  storeSession,
  type AuthSessionUpdatedDetail,
} from "@/lib/authStorage";
import {
  AUTH_LOGIN_TIMEOUT_MS,
  AUTH_SESSION_EXPIRED_MESSAGE,
  AUTH_STATUS_TIMEOUT_MS,
  FORCED_PASSWORD_ROUTE_HASH,
  authLoginErrorMessage,
  authStatusErrorMessage,
  fetchGatewayCapability,
  fetchAuthStatus,
  gatewayRefreshDelayMs,
  loginWithCredentials,
  revokeSession,
  sessionExpiryMs,
} from "@/lib/authLogin";

export { getStoredToken } from "@/lib/authStorage";

export interface AuthState {
  isAuthenticated: boolean;
  isChecking: boolean;
  /**
   * Legacy flag retained so older App code still compiles. Status/probe errors
   * are fail-closed and never set this to true; use `statusError` + `retryStatus`.
   */
  connectionError: boolean;
  /** Human-readable status-probe failure shown while staying on the login screen. */
  statusError: string | null;
  /** Re-run `GET /dashboard/api/auth/status` after a probe failure. */
  retryStatus: () => void;
  loginError: string | null;
  token: string | null;
  /** Absolute epoch-millisecond deadline of the signed Dashboard session. */
  expiresAt: number | null;
  /** Absolute epoch-millisecond deadline of the short-lived Gateway capability. */
  gatewayExpiresAt: number | null;
  /** False for directory-user RBAC sessions, which use REST governance without a Gateway bearer. */
  gatewayCapable: boolean;
  /** Backend-reported session lifetime in seconds, when a fresh login supplied it. */
  expiresIn: number | null;
  login: (username: string, password: string) => Promise<boolean>;
  logout: () => void;
}

/**
 * Auth hook — gates the UI on the Dashboard API's own auth status.
 *
 * Flow:
 * 1. On mount (and on `retryStatus`), ask `GET /dashboard/api/auth/status`
 *    with the stored REST session. Auth-disabled deployments and valid
 *    sessions enter directly; a required-but-invalid/missing session stays on
 *    the login screen. Any status HTTP/network/timeout error also stays
 *    fail-closed on the login screen and surfaces `statusError`; it never
 *    flips a legacy `connectionError` bypass.
 * 2. `login(username, password)` exchanges credentials at
 *    `POST /dashboard/api/auth/login`. The response carries a signed,
 *    short-lived session for REST/SSE and the Gateway bearer capability.
 *    Both requests have a hard deadline (`AUTH_REQUEST_TIMEOUT_MS`), abort the
 *    fetch, and leave the form usable after a timeout.
 * 3. Tokens persist in localStorage (`uc_dashboard_token` /
 *    `uc_gateway_token`) plus `uc_session_expires_at`. The hook clears both
 *    capabilities when the session expires; `getGatewayToken()` also refuses
 *    to attach the Gateway bearer after the recorded deadline.
 */
export function useAuth(): AuthState {
  const [token, setToken] = useState<string | null>(getStoredToken);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [isChecking, setIsChecking] = useState(true);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [expiresAt, setExpiresAt] = useState<number | null>(() => getStoredSessionExpiry());
  const [gatewayExpiresAt, setGatewayExpiresAt] = useState<number | null>(() => getStoredGatewayExpiry());
  const [expiresIn, setExpiresIn] = useState<number | null>(null);
  const [checkAttempt, setCheckAttempt] = useState(0);
  /** Invalidates late status/login responses after logout, retry, or a newer login. */
  const authEpochRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    const epoch = authEpochRef.current;

    const checkAuth = async () => {
      try {
        const stored = getStoredToken();
        const status = await fetchAuthStatus(
          fetch,
          stored,
          controller.signal,
          AUTH_STATUS_TIMEOUT_MS,
        );
        if (cancelled || epoch !== authEpochRef.current) return;
        if (!status.authRequired || status.authenticated) {
          setStatusError(null);
          setLoginError(null);
          setToken(stored);
          setExpiresAt(getStoredSessionExpiry(stored));
          setGatewayExpiresAt(getStoredGatewayExpiry());
          setIsAuthenticated(true);
          return;
        }
        if (stored !== null) clearStoredSession();
        setToken(null);
        setExpiresAt(null);
        setGatewayExpiresAt(null);
        setExpiresIn(null);
        setStatusError(null);
        setIsAuthenticated(false);
      } catch (error) {
        if (cancelled || epoch !== authEpochRef.current) return;
        // Fail closed: an unreachable/broken status probe must not reveal the
        // command center. Keep stored tokens so a later retry or login can work.
        setIsAuthenticated(false);
        const message = authStatusErrorMessage(error);
        setStatusError(message);
        setLoginError(message);
      } finally {
        if (!cancelled && epoch === authEpochRef.current) setIsChecking(false);
      }
    };

    void checkAuth();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [checkAttempt]);

  const retryStatus = useCallback(() => {
    authEpochRef.current += 1;
    setStatusError(null);
    setLoginError(null);
    setIsAuthenticated(false);
    setIsChecking(true);
    setCheckAttempt((attempt) => attempt + 1);
  }, []);

  const login = useCallback(async (username: string, password: string): Promise<boolean> => {
    const epoch = ++authEpochRef.current;
    setLoginError(null);
    setStatusError(null);
    setIsAuthenticated(false);
    let outcome;
    try {
      outcome = await loginWithCredentials(
        fetch,
        username,
        password,
        undefined,
        AUTH_LOGIN_TIMEOUT_MS,
      );
    } catch (error) {
      if (epoch !== authEpochRef.current) return false;
      setLoginError(authLoginErrorMessage(error));
      return false;
    }
    if (epoch !== authEpochRef.current) return false;
    if (!outcome.ok) {
      setLoginError(outcome.message);
      return false;
    }
    const expiryMs = sessionExpiryMs(outcome.session);
    const temporaryPasswordExpiryMs =
      typeof outcome.session.temporaryPasswordExpiresAt === "number"
      && Number.isFinite(outcome.session.temporaryPasswordExpiresAt)
      && outcome.session.temporaryPasswordExpiresAt > 0
        ? outcome.session.temporaryPasswordExpiresAt * 1000
        : null;
    const effectiveExpiryMs = temporaryPasswordExpiryMs !== null
      ? expiryMs === null
        ? temporaryPasswordExpiryMs
        : Math.min(expiryMs, temporaryPasswordExpiryMs)
      : expiryMs;
    const gatewayExpiryMs = outcome.session.gatewayAccessToken
      ? sessionExpiryMs({
          expiresAt: outcome.session.gatewayExpiresAt,
          expiresIn: outcome.session.gatewayExpiresIn,
        })
      : null;
    storeSession(
      outcome.session.accessToken,
      outcome.session.gatewayAccessToken,
      effectiveExpiryMs,
      gatewayExpiryMs,
      temporaryPasswordExpiryMs,
    );
    if (
      outcome.session.mustChangePassword
      && typeof window !== "undefined"
      && window.location.hash !== FORCED_PASSWORD_ROUTE_HASH
    ) {
      // Login may be initiated from the default dashboard overview. Route
      // generated-credential holders straight to the enterprise onboarding
      // panel so they immediately see the forced password form rather than
      // permission errors. Hash-only updates stay inside the SPA.
      window.location.hash = FORCED_PASSWORD_ROUTE_HASH;
    }
    setToken(outcome.session.accessToken);
    setExpiresAt(effectiveExpiryMs);
    setGatewayExpiresAt(gatewayExpiryMs);
    setExpiresIn(outcome.session.expiresIn > 0 ? outcome.session.expiresIn : null);
    setLoginError(null);
    setStatusError(null);
    setIsChecking(false);
    setIsAuthenticated(true);
    return true;
  }, []);

  const endSession = useCallback((message: string | null) => {
    authEpochRef.current += 1;
    clearStoredSession();
    setToken(null);
    setIsAuthenticated(false);
    setStatusError(null);
    setLoginError(message);
    setIsChecking(false);
    setExpiresAt(null);
    setGatewayExpiresAt(null);
    setExpiresIn(null);
  }, []);

  const logout = useCallback(() => {
    const session = getStoredToken();
    const gateway = getGatewayToken();
    if (session) void revokeSession(fetch, session, gateway);
    endSession(null);
  }, [endSession]);

  // Expire the browser session at the deadline instead of waiting for a reload.
  // A directory user rotating their password receives a fresh generation-bound
  // bearer; consume the same-tab notification so this hook replaces its token
  // and expiry timer instead of logging out at the old deadline.
  useEffect(() => {
    const handleSessionUpdate = (event: Event) => {
      const detail = (event as CustomEvent<AuthSessionUpdatedDetail>).detail;
      const stored = getStoredToken();
      if (!stored) return;
      setToken(stored);
      setExpiresAt(getStoredSessionExpiry(stored));
      setGatewayExpiresAt(getStoredGatewayExpiry());
      setExpiresIn(typeof detail?.expiresIn === "number" ? detail.expiresIn : null);
      setStatusError(null);
      setLoginError(null);
      setIsChecking(false);
      setIsAuthenticated(true);
    };
    window.addEventListener(AUTH_SESSION_UPDATED_EVENT, handleSessionUpdate);
    return () => window.removeEventListener(AUTH_SESSION_UPDATED_EVENT, handleSessionUpdate);
  }, []);

  useEffect(() => {
    if (!isAuthenticated || expiresAt === null) return;
    const remaining = expiresAt - Date.now();
    const delay = remaining <= 0 ? 0 : Math.min(remaining, 2_147_483_647);
    const timer = window.setTimeout(() => endSession(AUTH_SESSION_EXPIRED_MESSAGE), delay);
    return () => window.clearTimeout(timer);
  }, [isAuthenticated, expiresAt, endSession]);

  // Refresh the short-lived Gateway capability while the Dashboard session is
  // alive. A legacy/static token has no recorded gateway deadline and keeps
  // its historical behaviour; a signed capability is refreshed one minute
  // before expiry and retried every 15 seconds after a transient failure.
  useEffect(() => {
    if (!isAuthenticated || expiresAt === null || token === null) return;
    // Directory users never receive the shared Gateway capability; do not
    // retry the owner-only exchange endpoint on a timer for these sessions.
    if (isDirectorySessionToken(token)) return;
    const gatewayToken = getGatewayToken();
    const needsUpgrade = gatewayExpiresAt === null && (gatewayToken === "" || gatewayToken === null);
    if (gatewayExpiresAt === null && !needsUpgrade) return;
    let cancelled = false;
    let controller: AbortController | null = null;
    const delay = gatewayExpiresAt === null
      ? 1_000
      : (gatewayRefreshDelayMs(gatewayExpiresAt) ?? 1_000);
    let timer: number;
    const refresh = async () => {
      if (cancelled) return;
      const session = getStoredToken();
      if (!session) return;
      controller = new AbortController();
      try {
        const capability = await fetchGatewayCapability(fetch, session, controller.signal);
        if (cancelled) return;
        if (capability) {
          storeGatewayCapability(capability.token, capability.expiresAtMs);
          setGatewayExpiresAt(capability.expiresAtMs);
          return;
        }
      } catch {
        if (cancelled) return;
      }
      if (!cancelled) timer = window.setTimeout(() => void refresh(), 15_000);
    };
    timer = window.setTimeout(() => void refresh(), delay);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller?.abort();
    };
  }, [isAuthenticated, gatewayExpiresAt, expiresAt, token]);

  return {
    isAuthenticated,
    isChecking,
    connectionError: false,
    statusError,
    retryStatus,
    loginError,
    token,
    expiresAt,
    gatewayExpiresAt,
    gatewayCapable: token === null || Boolean(getGatewayToken()),
    expiresIn,
    login,
    logout,
  };
}
