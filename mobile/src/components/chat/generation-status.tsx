import { Icon } from "@/components/icon";
import { useI18n } from "@/i18n";
import { cn } from "@/utils/tailwind";
import { AlertCircle, RotateCcw } from "lucide-react-native";
import { useEffect } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from "react-native-reanimated";
import type { ChatMessageStatus } from "./types";

export function GenerationStatusIndicator({
  status,
}: {
  status: Extract<ChatMessageStatus, "pending" | "generating">;
}) {
  const { translations } = useI18n();
  const opacity = useSharedValue(0.35);

  useEffect(() => {
    opacity.value = withRepeat(
      withSequence(
        withTiming(1, { duration: 650 }),
        withTiming(0.35, { duration: 650 }),
      ),
      -1,
      false,
    );
    return () => {
      cancelAnimation(opacity);
    };
  }, [opacity]);

  const pulseStyle = useAnimatedStyle(() => ({
    opacity: opacity.value,
  }));

  const label =
    status === "pending"
      ? translations.chat.statusPending
      : translations.chat.statusGenerating;

  return (
    <View
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      className="flex-row items-center gap-2.5 py-1.5"
    >
      <ActivityIndicator size="small" />
      <Animated.View style={pulseStyle} className="flex-row items-center gap-1.5">
        <Text
          className={cn(
            "text-muted-foreground font-medium",
            process.env.EXPO_OS === "web" ? "text-[13px]" : "text-[14px]",
          )}
        >
          {label}
        </Text>
      </Animated.View>
    </View>
  );
}

export function MessageErrorCard({
  message,
  onRetry,
  retryDisabled,
}: {
  message?: string | null;
  onRetry?: () => void;
  retryDisabled?: boolean;
}) {
  const { translations } = useI18n();
  const displayMessage = message || translations.chat.errorGeneration;

  return (
    <View className="rounded-2xl bg-card border border-border px-3.5 py-3 gap-2.5 self-start max-w-full border-continuous">
      <View className="flex-row items-start gap-2.5">
        <View className="mt-0.5">
          <Icon icon={AlertCircle} className="w-4 h-4 text-muted-foreground" />
        </View>
        <Text
          selectable
          className={cn(
            "flex-1 text-foreground leading-relaxed",
            process.env.EXPO_OS === "web" ? "text-[13px]" : "text-[14px]",
          )}
        >
          {displayMessage}
        </Text>
      </View>

      {onRetry && (
        <View className="flex-row">
          <Pressable
            onPress={onRetry}
            disabled={retryDisabled}
            accessibilityRole="button"
            accessibilityLabel={translations.chat.retry}
            className={cn(
              "min-h-[40px] flex-row items-center gap-1.5 rounded-xl bg-foreground px-3.5 py-2 active:opacity-80",
              retryDisabled && "opacity-40",
            )}
          >
            <Icon icon={RotateCcw} className="w-3.5 h-3.5 text-background" />
            <Text className="text-[13px] font-medium text-background">
              {translations.chat.retry}
            </Text>
          </Pressable>
        </View>
      )}
    </View>
  );
}
