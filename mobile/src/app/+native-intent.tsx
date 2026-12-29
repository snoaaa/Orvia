import { isExpoSharingPath } from "@/utils/shared-pdf";

/**
 * Handles `orvia://expo-sharing` emitted by `expo-sharing` on Android (#136):
 * - Cold start (`initial: true`): lands on `/` instead of an unmatched route, then `ShareReceiver` routes once ready.
 * - Warm start (`initial: false`): returns `null` to cancel deep-link navigation so the current screen (including
 *   `/documents?spaceId=...`) is never clobbered while `ShareReceiver` inspects and handles the shared PDF.
 */
export function redirectSystemPath({
  path,
  initial,
}: {
  path: string | null;
  initial: boolean;
}): string | null {
  if (isExpoSharingPath(path)) {
    return initial ? "/" : null;
  }
  return path;
}
