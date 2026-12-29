import { Icon } from "@/components/icon";
import { useI18n } from "@/i18n";
import { cn } from "@/utils/tailwind";
import { ChevronDown, Square } from "lucide-react-native";
import { Pressable, Text, View } from "react-native";

/**
 * An answer the user stopped following (#259): the text received so far, a "Stopped" note and, when the server
 * message is known, a small action that fetches the full answer (the server kept generating and stored it).
 * It is not an error: there is no Retry here.
 */
export function StoppedAnswer({
  content,
  onShowFullAnswer,
  disabled,
}: {
  content: string;
  onShowFullAnswer?: () => void;
  disabled?: boolean;
}) {
  const { translations } = useI18n();
  const textSize = process.env.EXPO_OS === "web" ? "text-[13px]" : "text-[14px]";

  return (
    <View className="gap-2 self-start max-w-full">
      {content ? (
        <Text
          selectable
          className={cn(
            process.env.EXPO_OS === "web"
              ? "text-[13px] leading-[1.65] text-foreground"
              : "text-base leading-[22px] text-foreground",
          )}
        >
          {content}
        </Text>
      ) : null}

      <View className="flex-row flex-wrap items-center gap-3">
        <View className="flex-row items-center gap-1.5">
          <Icon icon={Square} className="w-3 h-3 text-muted-foreground" />
          <Text className={cn("text-muted-foreground font-medium", textSize)}>
            {translations.chat.stoppedNote}
          </Text>
        </View>

        {onShowFullAnswer ? (
          <Pressable
            onPress={onShowFullAnswer}
            disabled={disabled}
            accessibilityRole="button"
            accessibilityLabel={translations.chat.showFullAnswer}
            className={cn(
              "min-h-[36px] flex-row items-center gap-1 rounded-xl border border-border px-3 py-1.5 active:opacity-80",
              disabled && "opacity-40",
            )}
          >
            <Icon icon={ChevronDown} className="w-3.5 h-3.5 text-foreground" />
            <Text className={cn("font-medium text-foreground", textSize)}>
              {translations.chat.showFullAnswer}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}
