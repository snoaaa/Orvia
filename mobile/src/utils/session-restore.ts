/**
 * Pure decision table for restoring the stored session at app start (#132, #133).
 *
 * Kept dependency-free so `mobile/scripts/session-restore.test.cjs` can require it directly.
 *
 * The rule requested for the mobile app: **stay signed in until the user logs out** (or the API
 * definitively rejects the session / suspends the account). That means:
 *  - online and verified (`fetchMe === "success"`) → authenticated;
 *  - API says 401/403 on the session (`fetchMe` or `refresh` rejected) → signed out;
 *  - network unavailable during launch → keep the session from the stored tokens + cached profile
 *    (`authenticated_offline`) so offline spaces remain readable and no login is required.
 */

export type SessionRestoreAttempt = "success" | "rejected" | "unavailable" | "skipped";

export interface SessionRestoreSignals {
  /** At least an access or refresh token is stored in the OS keystore. */
  hasStoredSession: boolean;
  /** A stored access token can be re-enabled in memory for the authenticated shell. */
  hasAccessToken: boolean;
  /** The last known `/auth/me` profile was cached with the session. */
  hasCachedUser: boolean;
  /** Result of `GET /auth/me` during restore (`skipped` when the access token was not fresh). */
  fetchMe: SessionRestoreAttempt;
  /** Result of `POST /auth/refresh` during restore (`skipped` when not attempted). */
  refresh: SessionRestoreAttempt;
}

export type SessionRestoreDecision = "authenticated" | "authenticated_offline" | "signed_out";

export type TokenRefreshResult = "refreshed" | "rejected" | "unavailable";

export function shouldNotifyUnauthorized(
  status: number,
  refreshOutcome: TokenRefreshResult | "skipped",
): boolean {
  return status === 401 && refreshOutcome !== "unavailable";
}

export function decideSessionRestore(signals: SessionRestoreSignals): SessionRestoreDecision {
  if (!signals.hasStoredSession) return "signed_out";
  if (signals.fetchMe === "success") return "authenticated";
  if (signals.fetchMe === "rejected") return "signed_out";
  if (signals.refresh === "rejected") return "signed_out";
  if (signals.hasCachedUser && signals.hasAccessToken) return "authenticated_offline";
  return "signed_out";
}
