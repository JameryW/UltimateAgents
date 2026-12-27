/**
 * Browser credential storage for the dashboard.
 *
 * Two capabilities are stored separately after username/password sign-in:
 *
 * - `uc_dashboard_token` — the signed, short-lived session returned by the
 *   Dashboard API, attached to REST/SSE calls.
 * - `uc_gateway_token` — the bearer accepted by the Rust gRPC-Web Gateway,
 *   attached only to Gateway RPCs.
 *
 * Legacy single-token sessions stored only `uc_dashboard_token`; when the
 * gateway key is absent, the legacy value is reused for gRPC so existing
 * browser sessions keep working until they are replaced by a fresh login.
 */

export const DASHBOARD_TOKEN_STORAGE_KEY = "uc_dashboard_token";
export const GATEWAY_TOKEN_STORAGE_KEY = "uc_gateway_token";
/** Absolute epoch-millisecond deadline for the signed Dashboard session. */
export const SESSION_EXPIRES_AT_STORAGE_KEY = "uc_session_expires_at";
/** Earlier local deadline for an unrotated generated directory credential. */
export const TEMPORARY_PASSWORD_EXPIRES_AT_STORAGE_KEY = "uc_temporary_password_expires_at";
/** Absolute epoch-millisecond deadline for the short-lived Gateway capability. */
export const GATEWAY_EXPIRES_AT_STORAGE_KEY = "uc_gateway_expires_at";
/** Same-tab notification after a bearer is replaced by password rotation. */
export const AUTH_SESSION_UPDATED_EVENT = "uc-auth-session-updated";

export interface AuthSessionUpdatedDetail {
  expiresAtMs: number | null;
  expiresIn?: number | null;
}

function storage(): Storage | null {
  try {
    return typeof globalThis.localStorage === "undefined" ? null : globalThis.localStorage;
  } catch {
    return null;
  }
}

function removeSessionKeys(store: Storage): void {
  store.removeItem(DASHBOARD_TOKEN_STORAGE_KEY);
  store.removeItem(GATEWAY_TOKEN_STORAGE_KEY);
    store.removeItem(SESSION_EXPIRES_AT_STORAGE_KEY);
    store.removeItem(TEMPORARY_PASSWORD_EXPIRES_AT_STORAGE_KEY);
    store.removeItem(GATEWAY_EXPIRES_AT_STORAGE_KEY);
}

function decodeBase64Url(value: string): string | null {
  try {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const binary = globalThis.atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Read display-only metadata from signed dashboard sessions:
 * `ucs1.<payload>.<signature>` (environment owner) and
 * `uce1.<payload>.<signature>` (directory user with RBAC grants).
 * The signature is checked by the backend; this decode only feeds local expiry
 * scheduling and must never be treated as authentication.
 */
export function readStoredSessionMetadata(
  token: string | null | undefined,
): { expiresAtMs: number; username: string | null } | null {
  if (!token || !(token.startsWith("ucs1.") || token.startsWith("uce1."))) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const payloadText = decodeBase64Url(parts[1] ?? "");
  if (!payloadText) return null;
  try {
    const payload = JSON.parse(payloadText) as Record<string, unknown>;
    if (!payload || typeof payload !== "object" || payload.v !== 1) return null;
    const exp = Number(payload.exp);
    if (!Number.isFinite(exp) || exp <= 0) return null;
    return {
      expiresAtMs: exp * 1000,
      username: typeof payload.sub === "string" ? payload.sub : null,
    };
  } catch {
    return null;
  }
}

/** Directory-user sessions are RBAC-governed REST sessions and never hold a Gateway capability. */
export function isDirectorySessionToken(token: string | null | undefined): boolean {
  return typeof token === "string" && token.startsWith("uce1.");
}

function readStoredExpiresAt(store: Storage): number | null {
  try {
    const raw = store.getItem(SESSION_EXPIRES_AT_STORAGE_KEY);
    if (!raw) return null;
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

function readTemporaryPasswordExpiresAt(store: Storage): number | null {
  try {
    const raw = store.getItem(TEMPORARY_PASSWORD_EXPIRES_AT_STORAGE_KEY);
    if (!raw) return null;
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

function readGatewayExpiresAtMs(store: Storage): number | null {
  try {
    const raw = store.getItem(GATEWAY_EXPIRES_AT_STORAGE_KEY);
    if (!raw) return null;
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

function sessionExpiry(store: Storage, token: string | null): number | null {
  const fromToken = readStoredSessionMetadata(token)?.expiresAtMs ?? null;
  const baseline = fromToken ?? readStoredExpiresAt(store);
  if (baseline === null) return null;
  if (token?.startsWith("uce1.")) {
    const temporaryDeadline = readTemporaryPasswordExpiresAt(store);
    if (temporaryDeadline !== null) return Math.min(baseline, temporaryDeadline);
  }
  return baseline;
}

function isExpired(store: Storage, token: string | null, nowMs: number = Date.now()): boolean {
  const expiresAt = sessionExpiry(store, token);
  return expiresAt !== null && expiresAt <= nowMs;
}

/** REST/SSE session token, or the legacy static bearer secret. */
export function getStoredToken(): string | null {
  try {
    const store = storage();
    if (!store) return null;
    const token = store.getItem(DASHBOARD_TOKEN_STORAGE_KEY) ?? null;
    if (token && isExpired(store, token)) {
      removeSessionKeys(store);
      return null;
    }
    return token;
  } catch {
    return null;
  }
}

/**
 * Pure resolution of the Gateway credential. A stored gateway key wins even
 * when empty (an open Gateway); only a missing key falls back to the legacy
 * shared single-token value.
 */
export function resolveGatewayToken(
  sessionToken: string | null | undefined,
  gatewayToken: string | null | undefined,
): string | null {
  if (gatewayToken !== null && gatewayToken !== undefined) return gatewayToken;
  return sessionToken ?? null;
}

/** Gateway-only bearer for gRPC-Web Authorization headers. */
export function getGatewayToken(): string | null {
  try {
    const store = storage();
    if (!store) return null;
    const sessionToken = store.getItem(DASHBOARD_TOKEN_STORAGE_KEY) ?? null;
    if (isExpired(store, sessionToken)) {
      removeSessionKeys(store);
      return null;
    }
    if (isDirectorySessionToken(sessionToken)) return null;
    const gatewayExpiresAt = readGatewayExpiresAtMs(store);
    if (
      store.getItem(GATEWAY_TOKEN_STORAGE_KEY)
      && gatewayExpiresAt !== null
      && gatewayExpiresAt <= Date.now()
    ) {
      // Never fall back to the Dashboard session token here: an expired
      // gateway-scoped capability must stay unavailable until refreshed.
      return null;
    }
    return resolveGatewayToken(
      sessionToken,
      store.getItem(GATEWAY_TOKEN_STORAGE_KEY),
    );
  } catch {
    return null;
  }
}

/** Absolute epoch-millisecond deadline for the stored Gateway capability, raw (may be past). */
export function getStoredGatewayExpiry(): number | null {
  try {
    const store = storage();
    if (!store) return null;
    return readGatewayExpiresAtMs(store);
  } catch {
    return null;
  }
}

/**
 * Absolute epoch-millisecond expiry for the stored session, when known.
 * Returns null for expired/absent sessions or legacy opaque tokens.
 */
export function getStoredSessionExpiry(
  token?: string | null,
  nowMs: number = Date.now(),
): number | null {
  try {
    const store = storage();
    if (!store) return null;
    const sessionToken = token === undefined
      ? store.getItem(DASHBOARD_TOKEN_STORAGE_KEY)
      : token;
    if (!sessionToken) return null;
    const expiresAt = sessionExpiry(store, sessionToken);
    if (expiresAt === null || expiresAt <= nowMs) return null;
    return expiresAt;
  } catch {
    return null;
  }
}

/** Persist both capabilities after a successful username/password login. */
export function storeSession(
  accessToken: string,
  gatewayAccessToken?: string | null,
  expiresAtMs?: number | null,
  gatewayExpiresAtMs?: number | null,
  temporaryPasswordExpiresAtMs?: number | null,
): void {
  try {
    const store = storage();
    if (!store) return;
    store.setItem(DASHBOARD_TOKEN_STORAGE_KEY, accessToken);
    store.setItem(GATEWAY_TOKEN_STORAGE_KEY, gatewayAccessToken ?? "");
    const expiresAt = typeof expiresAtMs === "number" && Number.isFinite(expiresAtMs) && expiresAtMs > 0
      ? expiresAtMs
      : readStoredSessionMetadata(accessToken)?.expiresAtMs ?? null;
    if (expiresAt !== null) store.setItem(SESSION_EXPIRES_AT_STORAGE_KEY, String(Math.trunc(expiresAt)));
    else store.removeItem(SESSION_EXPIRES_AT_STORAGE_KEY);
    const temporaryPasswordExpiresAt =
      accessToken.startsWith("uce1.")
      && typeof temporaryPasswordExpiresAtMs === "number"
      && Number.isFinite(temporaryPasswordExpiresAtMs)
      && temporaryPasswordExpiresAtMs > 0
        ? Math.trunc(temporaryPasswordExpiresAtMs)
        : null;
    if (temporaryPasswordExpiresAt !== null) {
      store.setItem(
        TEMPORARY_PASSWORD_EXPIRES_AT_STORAGE_KEY,
        String(temporaryPasswordExpiresAt),
      );
    } else {
      store.removeItem(TEMPORARY_PASSWORD_EXPIRES_AT_STORAGE_KEY);
    }
    const gatewayExpiresAt =
      gatewayAccessToken && typeof gatewayExpiresAtMs === "number"
      && Number.isFinite(gatewayExpiresAtMs) && gatewayExpiresAtMs > 0
        ? Math.trunc(gatewayExpiresAtMs)
        : null;
    if (gatewayExpiresAt !== null) store.setItem(GATEWAY_EXPIRES_AT_STORAGE_KEY, String(gatewayExpiresAt));
    else store.removeItem(GATEWAY_EXPIRES_AT_STORAGE_KEY);
  } catch {
    /* localStorage may be unavailable (private mode, SSR) */
  }
}

/** Replace only the short-lived Gateway capability after a refresh. */
export function storeGatewayCapability(token: string, expiresAtMs: number | null): void {
  try {
    const store = storage();
    if (!store) return;
    store.setItem(GATEWAY_TOKEN_STORAGE_KEY, token);
    if (typeof expiresAtMs === "number" && Number.isFinite(expiresAtMs) && expiresAtMs > 0) {
      store.setItem(GATEWAY_EXPIRES_AT_STORAGE_KEY, String(Math.trunc(expiresAtMs)));
    } else {
      store.removeItem(GATEWAY_EXPIRES_AT_STORAGE_KEY);
    }
  } catch {
    /* localStorage may be unavailable (private mode, SSR) */
  }
}

/** Tell useAuth that the stored bearer/deadline was replaced in this tab. */
export function notifyAuthSessionUpdated(detail: AuthSessionUpdatedDetail): void {
  try {
    if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
    window.dispatchEvent(new CustomEvent<AuthSessionUpdatedDetail>(AUTH_SESSION_UPDATED_EVENT, { detail }));
  } catch {
    /* non-browser/SSR environments have no live hook to update */
  }
}

/** Remove both browser capabilities on logout or an invalid stored session. */
export function clearStoredSession(): void {
  try {
    const store = storage();
    if (!store) return;
    removeSessionKeys(store);
  } catch {
    /* ignore */
  }
}
