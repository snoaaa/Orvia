import { useI18n } from "@/i18n";
import { useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import type { StreamingStore } from "./streaming-store";

/**
 * The answer growing as it streams. For screen readers it is one element labelled "searching / generating":
 * the text is hidden from them, so no delta is read out; the finished answer is announced once (#259).
 */
export function StreamingMessage({ store }: { store: StreamingStore }) {
  const { translations } = useI18n();
  const text = useSyncExternalStore(store.subscribe, store.get, store.get);
  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={translations.chat.statusGenerating}
    >
      <Text
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        className={
          process.env.EXPO_OS === "web"
            ? "text-[13px] leading-[1.65] text-foreground"
            : "text-base leading-[22px] text-foreground"
        }
      >
        {text || "..."}
        <Text className="opacity-40">{"\u258C"}</Text>
      </Text>
    </View>
  );
}
