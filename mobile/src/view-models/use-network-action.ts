import { useI18n } from "@/i18n";
import {
  isActionBlockedOffline,
  isActionQueuedOffline,
  networkReasonKey,
  type NetworkAction,
} from "@/utils/network-actions";
import { useNetwork } from "./network-context";

/** Whether an action is blocked by the lack of network, and the text that explains why (#290). */
export function useNetworkAction(action: NetworkAction): {
  blocked: boolean;
  reason: string | null;
  /** Shown instead of a reason when the action is allowed offline because it is queued (#289). */
  note: string | null;
} {
  const { translations } = useI18n();
  const { isOffline } = useNetwork();
  const blocked = isActionBlockedOffline(action, isOffline);
  return {
    blocked,
    reason: blocked ? translations.network.reasons[networkReasonKey(action)] : null,
    note: isActionQueuedOffline(action, isOffline) ? translations.network.queue.inputNote : null,
  };
}
