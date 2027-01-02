import { Icon } from "@/components/icon";
import { useI18n } from "@/i18n";
import type { DocumentViewerStatus } from "@/models/document";
import type { LucideIcon } from "lucide-react-native";
import {
  AlertCircle,
  FileWarning,
  FileX,
  KeyRound,
  Lock,
} from "lucide-react-native";
import { ActivityIndicator, Pressable, Text, View } from "react-native";

interface ViewerStatePanelProps {
  status: Exclude<DocumentViewerStatus, "ready">;
  onRetry: () => void;
  onGoBack: () => void;
}

export function ViewerStatePanel({
  status,
  onRetry,
  onGoBack,
}: ViewerStatePanelProps) {
  const { translations } = useI18n();

  if (status === "loading") {
    return (
      <View className="flex-1 items-center justify-center px-8 gap-3">
        <ActivityIndicator size="large" />
        <Text className="text-[14px] text-muted-foreground text-center">
          {translations.viewer.loading}
        </Text>
      </View>
    );
  }

  let icon: LucideIcon = AlertCircle;
  let title = translations.viewer.errorTitle;
  let description = translations.viewer.errorDescription;
  let showRetry = true;

  if (status === "forbidden") {
    icon = Lock;
    title = translations.viewer.forbiddenTitle;
    description = translations.viewer.forbiddenDescription;
    showRetry = false;
  } else if (status === "not_found") {
    icon = FileX;
    title = translations.viewer.notFoundTitle;
    description = translations.viewer.notFoundDescription;
    showRetry = false;
  } else if (status === "unauthorized") {
    icon = KeyRound;
    title = translations.viewer.unauthorizedTitle;
    description = translations.viewer.unauthorizedDescription;
    showRetry = true;
  } else if (status === "unsupported") {
    icon = FileWarning;
    title = translations.viewer.unsupportedTitle;
    description = translations.viewer.unsupportedDescription;
    showRetry = false;
  } else if (status === "display") {
    icon = FileWarning;
    description = translations.viewer.displayDescription;
  }

  return (
    <View className="flex-1 items-center justify-center px-8">
      <View className="w-14 h-14 rounded-2xl bg-muted border border-border items-center justify-center mb-4">
        <Icon icon={icon} className="w-6 h-6 text-foreground" />
      </View>
      <Text className="text-[18px] font-semibold text-foreground text-center">
        {title}
      </Text>
      <Text className="text-[14px] text-muted-foreground text-center mt-1.5 leading-relaxed max-w-[300px]">
        {description}
      </Text>

      <View className="flex-row items-center gap-3 mt-6">
        {showRetry && (
          <Pressable
            onPress={onRetry}
            className="rounded-xl bg-foreground px-5 py-2.5 active:opacity-80"
          >
            <Text className="text-[14px] font-medium text-background">
              {translations.viewer.retry}
            </Text>
          </Pressable>
        )}
        <Pressable
          onPress={onGoBack}
          className="rounded-xl bg-muted border border-border px-5 py-2.5 active:opacity-70"
        >
          <Text className="text-[14px] font-medium text-foreground">
            {translations.viewer.goBack}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}
