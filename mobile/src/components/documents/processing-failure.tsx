import { OfflineReason } from "@/components/offline-reason";
import { useI18n } from "@/i18n";
import {
  canRetryProcessing,
  processingFailureDetail,
  processingFailureKind,
} from "@/utils/processing-failure";
import type { ProcessingRetryState } from "@/view-models";
import { ActivityIndicator, Pressable, Text, View } from "react-native";

/** Why a document could not be processed and what to do next (#275), for document managers only. */
export function ProcessingFailure({
  title,
  reason,
  retryState,
  offline = false,
  onRetry,
}: {
  /** Of the document, for the screen reader. */
  title: string;
  reason: string | null | undefined;
  retryState: ProcessingRetryState | undefined;
  offline?: boolean;
  onRetry: () => void;
}) {
  const { translations, format } = useI18n();
  const t = translations.documents.failure;
  const kind = processingFailureKind(reason);
  const canRetry = canRetryProcessing(kind);
  const detail = canRetry ? processingFailureDetail(reason) : null;
  const retrying = retryState === "sending";
  const disabled = retrying || offline;

  return (
    <View className="gap-1.5">
      <Text className="text-[13px] leading-snug text-destructive">{t[kind]}</Text>
      {detail ? (
        <Text numberOfLines={2} className="text-[12px] text-muted-foreground">
          {format(t.detail, { reason: detail })}
        </Text>
      ) : null}
      {canRetry ? (
        <Pressable
          onPress={onRetry}
          disabled={disabled}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={format(t.retryLabel, { title })}
          accessibilityState={{ disabled, busy: retrying }}
          className={`self-start flex-row items-center gap-2 rounded-lg border border-border bg-card px-3 py-1.5 ${
            disabled ? "opacity-50" : "active:bg-muted"
          }`}
        >
          {retrying ? <ActivityIndicator size="small" /> : null}
          <Text className="text-[13px] font-medium text-foreground">
            {retrying ? t.retrying : t.retry}
          </Text>
        </Pressable>
      ) : null}
      {canRetry && offline && !retryState ? (
        <OfflineReason reason={t.retryNetwork} className="px-0" />
      ) : null}
      {retryState && retryState !== "sending" ? (
        <Text accessibilityLiveRegion="polite" className="text-[13px] text-destructive">
          {retryState === "network" ? t.retryNetwork : retryState === "forbidden" ? t.retryForbidden : t.retryFailed}
        </Text>
      ) : null}
    </View>
  );
}
