import { Icon } from "@/components/icon";
import { useI18n } from "@/i18n";
import { useNetwork } from "@/view-models/network-context";
import { AlertCircle, Clock } from "lucide-react-native";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import type { ChatMessage } from "./types";

/**
 * Under a question asked offline (#289): where it stands (waiting for the connection, sending, not sent) and what the
 * user can do. Cancel is disabled while the question is being sent, with the reason shown as text.
 */
export function QueuedQuestionBar({
  queue,
  onCancel,
  onRetry,
}: {
  queue: NonNullable<ChatMessage["queue"]>;
  onCancel?: (queueId: string) => void;
  onRetry?: (queueId: string) => void;
}) {
  const { translations } = useI18n();
  const { isOffline } = useNetwork();
  const t = translations.network.queue;

  const failedText =
    queue.errorCode === "not_found"
      ? t.failedNotFound
      : queue.errorCode === "validation"
        ? t.failedValidation
        : queue.errorCode === "server"
          ? t.failedServer
          : t.failed;
  const statusText =
    queue.state === "failed" ? failedText : queue.state === "sending" ? t.sending : isOffline ? t.waiting : t.waitingOnline;

  return (
    <View className="mb-2 max-w-[80%] items-end gap-1 self-end" accessibilityLiveRegion="polite">
      <View className="flex-row items-center gap-1.5">
        {queue.state === "sending" ? (
          <ActivityIndicator size="small" />
        ) : (
          <Icon
            icon={queue.state === "failed" ? AlertCircle : Clock}
            className="h-3.5 w-3.5 text-muted-foreground"
          />
        )}
        <Text className="text-[12px] text-muted-foreground">{statusText}</Text>
      </View>
      <View className="flex-row items-center gap-1">
        {queue.state === "failed" && onRetry ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => onRetry(queue.id)}
            className="min-h-[32px] justify-center rounded-lg px-2.5 py-1.5 active:bg-muted/70"
          >
            <Text className="text-[12px] font-medium text-foreground">{t.retry}</Text>
          </Pressable>
        ) : null}
        {onCancel ? (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled: !queue.canCancel }}
            disabled={!queue.canCancel}
            onPress={() => onCancel(queue.id)}
            className={`min-h-[32px] justify-center rounded-lg px-2.5 py-1.5 active:bg-muted/70 ${queue.canCancel ? "" : "opacity-50"}`}
          >
            <Text className="text-[12px] font-medium text-foreground">{t.cancel}</Text>
          </Pressable>
        ) : null}
      </View>
      {queue.state === "sending" ? (
        <Text className="text-[11px] text-muted-foreground">{t.cancelBlocked}</Text>
      ) : null}
    </View>
  );
}
