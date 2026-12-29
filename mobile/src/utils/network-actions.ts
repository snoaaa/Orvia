/**
 * Which actions need the network (#290). Pure, so it runs under `node --test`.
 * Read-only content (history, downloaded documents) is never listed here: it stays usable offline.
 */

export type NetworkAction =
  | "send"
  | "save"
  | "share"
  | "report"
  | "import"
  | "download"
  | "renameChat"
  | "deleteChat"
  | "onlineSearch";

/** Key of the explanation shown for a blocked action (`translations.network.reasons[key]`). */
export type NetworkReasonKey = "send" | "answerActions" | "import" | "download" | "chatEdit" | "search";

/**
 * Hook for the offline question queue (#289): once questions can be queued while offline, set this to true
 * and `send` stops being blocked. Nothing else needs to change.
 */
export const CAN_SEND_WHILE_OFFLINE = false;

const REASONS: Record<NetworkAction, NetworkReasonKey> = {
  send: "send",
  save: "answerActions",
  share: "answerActions",
  report: "answerActions",
  import: "import",
  download: "download",
  renameChat: "chatEdit",
  deleteChat: "chatEdit",
  onlineSearch: "search",
};

export function isActionBlockedOffline(action: NetworkAction, isOffline: boolean): boolean {
  if (!isOffline) return false;
  if (action === "send" && CAN_SEND_WHILE_OFFLINE) return false;
  return true;
}

export function networkReasonKey(action: NetworkAction): NetworkReasonKey {
  return REASONS[action];
}
