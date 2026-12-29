import { Icon } from "@/components/icon";
import { useI18n } from "@/i18n";
import type { MessageCitation } from "@/models/chat";
import {
  answerOfflineStatus,
  isReferenceAvailableOffline,
  type DownloadedVersions,
} from "@/utils/offline-availability";
import { useDownloadedVersions } from "@/view-models/use-downloaded-versions";
import { useNetwork } from "@/view-models/network-context";
import { CircleCheck, CloudOff, HardDrive } from "lucide-react-native";
import { Text, View } from "react-native";

/** Whether a cited source is stored on this device, for the exact version the answer cites (#290). */
export function useCitationOfflineAvailability(): (citation: MessageCitation) => boolean {
  const { versions } = useDownloadedVersions();
  return (citation) => isReferenceAvailableOffline(citation, versions);
}

/** The label under an answer: whether all its sources are on this device. Nothing is claimed for answers without sources. */
export function AnswerOfflineBadge({ citations }: { citations: MessageCitation[] }) {
  const { translations } = useI18n();
  const { isOffline } = useNetwork();
  const { supported, versions } = useDownloadedVersions();

  // Expo web cannot download anything: only say it while offline, where it explains what is shown.
  if (!supported && !isOffline) return null;
  const status = answerOfflineStatus(citations, versions as DownloadedVersions);

  // An answer without sources: it is on screen, so it is saved. Only worth saying while offline.
  if (status === "no_references" && !isOffline) return null;

  const t = translations.network;
  const label =
    status === "available"
      ? t.answerAvailable
      : status === "partial"
        ? t.answerPartial
        : status === "unavailable"
          ? t.answerUnavailable
          : t.answerSaved;
  const icon = status === "available" ? CircleCheck : status === "no_references" ? HardDrive : CloudOff;

  return (
    <View
      accessible
      accessibilityLabel={label}
      className="mt-1.5 flex-row items-center gap-1.5 self-start"
    >
      <Icon icon={icon} className="h-3.5 w-3.5 text-muted-foreground" />
      <Text className="text-[11px] font-medium text-muted-foreground">{label}</Text>
    </View>
  );
}
