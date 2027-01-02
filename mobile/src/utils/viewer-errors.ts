/**
 * Why a document could not be shown (#419). No Expo import, so it runs under `node --test`.
 *
 * `download` covers the request itself; every other stage happens on the phone once the file has arrived,
 * so the screen must not blame the connection for it.
 */
export type ViewerFailureStage = "download" | "read_file" | "load_viewer" | "webview" | "render";

export interface ViewerFailure {
  stage: ViewerFailureStage;
  message: string;
}

export function viewerFailure(stage: ViewerFailureStage, err: unknown): ViewerFailure {
  const message =
    err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return { stage, message: message.trim() || "Unknown error" };
}

/** `display` when the phone could not show a file it has, `error` when the file did not arrive. */
export function viewerStatusForStage(stage: ViewerFailureStage): "display" | "error" {
  return stage === "download" ? "error" : "display";
}

/**
 * One line per failure, kept in release builds so that `adb logcat -s ReactNativeJS` shows the real cause.
 * Only the document id and the technical reason: no title, address or token.
 */
export function logViewerFailure(documentId: string, failure: ViewerFailure): void {
  console.warn(
    `[viewer] ${JSON.stringify({ documentId, stage: failure.stage, message: failure.message.slice(0, 300) })}`,
  );
}

/**
 * Runs an authenticated download, and once more with a renewed token when the server answers 401
 * (same behaviour as the offline downloads).
 */
export async function withTokenRetry<T>(
  run: () => Promise<T>,
  isUnauthorized: (err: unknown) => boolean,
  renewToken: () => Promise<unknown>,
): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (!isUnauthorized(err)) throw err;
    await renewToken();
    return run();
  }
}
