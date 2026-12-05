import { Icon } from "@/components/icon";
import { useI18n } from "@/i18n";
import { ChevronDown, ChevronUp, Crosshair, Quote } from "lucide-react-native";
import { Pressable, Text, View } from "react-native";

interface CitationExcerptSheetProps {
  excerpt: string | null;
  marker: number | null;
  citedPage: number | null;
  hasZone: boolean;
  expanded: boolean;
  onToggle: () => void;
  onFocusZone: () => void;
}

export function CitationExcerptSheet({
  excerpt,
  marker,
  citedPage,
  hasZone,
  expanded,
  onToggle,
  onFocusZone,
}: CitationExcerptSheetProps) {
  const { translations, format } = useI18n();

  if (!excerpt && !hasZone) {
    return null;
  }

  const pageLabel =
    citedPage !== null
      ? format(translations.viewer.pageShort, { page: citedPage })
      : null;

  const badge =
    marker !== null ? (
      <View className="px-1.5 py-0.5 rounded bg-muted border border-border">
        <Text className="text-[11px] font-semibold text-foreground">
          [{marker}]
        </Text>
      </View>
    ) : (
      <Icon icon={Quote} className="w-3.5 h-3.5 text-muted-foreground" />
    );

  if (!expanded) {
    return (
      <View className="items-center mb-2">
        <Pressable
          onPress={onToggle}
          className="flex-row items-center gap-2 rounded-full bg-card border border-border px-3.5 py-2 shadow-float active:bg-muted"
        >
          {badge}
          <Text className="text-[13px] font-medium text-foreground">
            {translations.viewer.citedSource}
            {pageLabel ? ` · ${pageLabel}` : ""}
          </Text>
          <Icon icon={ChevronUp} className="w-3.5 h-3.5 text-muted-foreground" />
        </Pressable>
      </View>
    );
  }

  return (
    <View className="mx-3 mb-2 rounded-2xl bg-card border border-border p-3.5 shadow-float border-continuous">
      <View className="flex-row items-center justify-between gap-2 mb-2">
        <View className="flex-row items-center gap-2 flex-1">
          {badge}
          <Text className="text-[13px] font-semibold text-foreground" numberOfLines={1}>
            {translations.viewer.citedSource}
            {pageLabel ? ` · ${pageLabel}` : ""}
          </Text>
        </View>

        <View className="flex-row items-center gap-1.5">
          {hasZone && (
            <Pressable
              onPress={onFocusZone}
              className="flex-row items-center gap-1 rounded-lg bg-secondary px-2.5 py-1.5 active:bg-muted"
            >
              <Icon icon={Crosshair} className="w-3.5 h-3.5 text-foreground" />
              <Text className="text-[12px] font-medium text-foreground">
                {translations.viewer.focusZone}
              </Text>
            </Pressable>
          )}
          <Pressable
            onPress={onToggle}
            accessibilityRole="button"
            className="p-1.5 rounded-lg active:bg-muted"
          >
            <Icon icon={ChevronDown} className="w-4 h-4 text-muted-foreground" />
          </Pressable>
        </View>
      </View>

      {excerpt && (
        <View className="border-l-2 border-amber-500 pl-3">
          <Text
            selectable
            numberOfLines={4}
            className="text-[13px] leading-relaxed text-muted-foreground"
          >
            {excerpt}
          </Text>
        </View>
      )}
    </View>
  );
}
