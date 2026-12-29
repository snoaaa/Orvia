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
 * Questions can be asked while offline (#289): they are stored on the device and sent when the network is back.
 * Set to false to block sending offline again, with the explanation of `reasons.send`.
 */
export const CAN_SEND_WHILE_OFFLINE = true;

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

/** True when the action is allowed offline because it is queued and done later (asking a question). */
export function isActionQueuedOffline(action: NetworkAction, isOffline: boolean): boolean {
  return isOffline && action === "send" && CAN_SEND_WHILE_OFFLINE;
}

export function networkReasonKey(action: NetworkAction): NetworkReasonKey {
  return REASONS[action];
}
