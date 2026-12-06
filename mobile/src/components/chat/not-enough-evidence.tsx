import { Icon } from "@/components/icon";
import { useI18n } from "@/i18n";
import { normalizeAssistantEvidence } from "@/utils/chat-helpers";
import { cn } from "@/utils/tailwind";
import { FileSearch, Layers, SearchX } from "lucide-react-native";
import { Pressable, Text, View } from "react-native";
import { MessageResponse } from "./message";

export function NotEnoughEvidenceCard({
  content,
  spaceName,
  onSearchAllSpaces,
  disabled,
}: {
  content: string;
  spaceName?: string | null;
  onSearchAllSpaces?: () => void;
  disabled?: boolean;
}) {
  const { translations, format } = useI18n();
  const sanitized = normalizeAssistantEvidence({
    content,
    notEnoughEvidence: true,
  });
  const displayBody =
    sanitized.content || translations.chat.notEnoughEvidenceBody;

  return (
    <View className="rounded-2xl bg-card border border-border px-4 py-3.5 gap-2.5 self-start max-w-full border-continuous">
      {/* Distinct monochrome header */}
      <View className="flex-row items-center justify-between gap-2 flex-wrap">
        <View className="flex-row items-center gap-2">
          <View className="w-6 h-6 rounded-lg bg-muted border border-border/60 items-center justify-center">
            <Icon icon={SearchX} className="w-3.5 h-3.5 text-foreground" />
          </View>
          <Text className="text-[13px] font-semibold text-foreground">
            {translations.chat.notEnoughEvidenceTitle}
          </Text>
        </View>

        {spaceName && (
          <View className="rounded-full bg-muted border border-border/60 px-2.5 py-0.5 max-w-[180px]">
            <Text
              numberOfLines={1}
              className="text-[11px] font-medium text-muted-foreground"
            >
              {format(translations.chat.notEnoughEvidenceScope, {
                space: spaceName,
              })}
            </Text>
          </View>
        )}
      </View>

      {/* Sanitized answer text with zero citation markers */}
      <View className="min-w-0">
        <MessageResponse>{displayBody}</MessageResponse>
      </View>

      {/* Honest no-invention footer + optional broaden action when filtered by space */}
      <View className="border-t border-border/60 pt-2.5 gap-2.5">
        <View className="flex-row items-start gap-2">
          <View className="mt-0.5">
            <Icon
              icon={FileSearch}
              className="w-3.5 h-3.5 text-muted-foreground"
            />
          </View>
          <Text
            className={cn(
              "flex-1 text-muted-foreground leading-snug",
              process.env.EXPO_OS === "web" ? "text-[12px]" : "text-[13px]",
            )}
          >
            {translations.chat.notEnoughEvidenceHint}
          </Text>
        </View>

        {onSearchAllSpaces && (
          <View className="flex-row">
            <Pressable
              onPress={onSearchAllSpaces}
              disabled={disabled}
              accessibilityRole="button"
              accessibilityLabel={translations.chat.searchAllSpaces}
              className={cn(
                "min-h-[38px] flex-row items-center gap-1.5 rounded-xl bg-muted border border-border px-3 py-2 active:opacity-75",
                disabled && "opacity-40",
              )}
            >
              <Icon icon={Layers} className="w-3.5 h-3.5 text-foreground" />
              <Text className="text-[13px] font-medium text-foreground">
                {translations.chat.searchAllSpaces}
              </Text>
            </Pressable>
          </View>
        )}
      </View>
    </View>
  );
}
