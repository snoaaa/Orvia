/**
 * Pure helpers for recognising account-status errors from the Orvia API (#134).
 * Kept dependency-free so the node test script can `require` this file directly.
 */

/**
 * The API's JwtAuthGuard and /auth/refresh answer suspended accounts with
 * `403 { message: "Account suspended" }` (see api/src/auth/guards/jwt-auth.guard.ts and
 * api/src/auth/services/session.service.ts). Match that message (case-insensitive) and the
 * portal-style longer wording, so the app can sign the user out with an explanation.
 */
export function isSuspendedAccountMessage(message: unknown): boolean {
  if (typeof message !== "string") return false;
  return /\baccount\s+(?:is\s+|has\s+been\s+)?suspended\b/i.test(message);
}
