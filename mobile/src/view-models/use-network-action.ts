import { useI18n } from "@/i18n";
import { isActionBlockedOffline, networkReasonKey, type NetworkAction } from "@/utils/network-actions";
import { useNetwork } from "./network-context";

/** Whether an action is blocked by the lack of network, and the text that explains why (#290). */
export function useNetworkAction(action: NetworkAction): { blocked: boolean; reason: string | null } {
  const { translations } = useI18n();
  const { isOffline } = useNetwork();
  const blocked = isActionBlockedOffline(action, isOffline);
  return { blocked, reason: blocked ? translations.network.reasons[networkReasonKey(action)] : null };
}
