import { Icon } from "@/components/icon";
import { useI18n } from "@/i18n";
import type { ImportState } from "@/view-models";
import type { ImportErrorKind } from "@/utils/import-errors";
import { AlertCircle, CheckCircle2 } from "lucide-react-native";
import { ActivityIndicator, Pressable, Text, View } from "react-native";

function ActionButton({
  label,
  onPress,
  primary = false,
}: {
  label: string;
  onPress: () => void;
  primary?: boolean;
}) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      className={
        primary
          ? "rounded-lg bg-foreground px-3 py-1.5 active:opacity-80"
          : "rounded-lg border border-border bg-card px-3 py-1.5 active:bg-muted"
      }
    >
      <Text
        className={
          primary
            ? "text-[13px] font-medium text-background"
            : "text-[13px] font-medium text-foreground"
        }
      >
        {label}
      </Text>
    </Pressable>
  );
}

/** Progress, result and error of the current import, with cancel / retry / dismiss. */
export function ImportStatusBar({
  state,
  canRetry,
  onCancel,
  onRetry,
  onDismiss,
}: {
  state: ImportState;
  canRetry: boolean;
  onCancel: () => void;
  onRetry: () => void;
  onDismiss: () => void;
}) {
  const { translations, format } = useI18n();
  const t = translations.documents.import;

  if (state.status === "idle") return null;

  const errorText = (kind: ImportErrorKind, expected?: "pdf" | "image"): string => {
    switch (kind) {
      case "invalidType":
        return expected === "image" ? t.errorNotImage : t.errorNotPdf;
      case "tooLarge":
        return t.errorTooLarge;
      case "cameraDenied":
        return t.errorCameraDenied;
      case "unauthenticated":
        return t.errorUnauthenticated;
      case "forbidden":
        return t.errorForbidden;
      case "notFound":
        return t.errorNotFound;
      case "duplicate":
        return t.errorDuplicate;
      case "payloadTooLarge":
        return t.errorPayloadTooLarge;
      case "badRequest":
        return t.errorBadRequest;
      case "network":
        return t.errorNetwork;
      default:
        return t.errorGeneric;
    }
  };

  let body: React.ReactNode;
  if (state.status === "picking") {
    body = (
      <View className="flex-row items-center gap-2.5">
        <ActivityIndicator size="small" />
        <Text className="flex-1 text-[14px] text-foreground">{t.picking}</Text>
      </View>
    );
  } else if (state.status === "uploading") {
    body = (
      <View className="gap-2">
        <View className="flex-row items-center gap-2.5">
          <Text numberOfLines={1} className="flex-1 text-[14px] text-foreground">
            {format(t.uploading, { file: state.fileName, percent: state.percent })}
          </Text>
          <ActionButton label={t.cancel} onPress={onCancel} />
        </View>
        <View className="h-1.5 rounded-full bg-muted overflow-hidden">
          <View
            className="h-full bg-foreground"
            style={{ width: `${state.percent}%` }}
            accessibilityRole="progressbar"
            accessibilityValue={{ min: 0, max: 100, now: state.percent }}
          />
        </View>
      </View>
    );
  } else if (state.status === "success") {
    body = (
      <View className="flex-row items-center gap-2.5">
        <Icon icon={CheckCircle2} className="w-4.5 h-4.5 text-foreground" />
        <Text className="flex-1 text-[14px] text-foreground">
          {format(t.success, { file: state.fileName })}
        </Text>
        <ActionButton label={t.dismiss} onPress={onDismiss} />
      </View>
    );
  } else {
    body = (
      <View className="flex-row flex-wrap items-center gap-2.5">
        <Icon icon={AlertCircle} className="w-4.5 h-4.5 text-foreground shrink-0" />
        <Text className="flex-1 min-w-[160px] text-[14px] text-foreground">
          {state.message ?? errorText(state.kind, state.expected)}
        </Text>
        <View className="flex-row items-center gap-2 shrink-0">
          {canRetry && <ActionButton primary label={t.retry} onPress={onRetry} />}
          <ActionButton label={t.dismiss} onPress={onDismiss} />
        </View>
      </View>
    );
  }

  return (
    <View
      accessibilityLiveRegion="polite"
      className="mx-4 mt-3 rounded-xl border border-border bg-muted px-3.5 py-3"
    >
      {body}
    </View>
  );
}
