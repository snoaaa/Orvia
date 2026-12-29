import { Icon } from "@/components/icon";
import { useI18n } from "@/i18n";
import type { SearchFilters } from "@/models/search";
import type { Space } from "@/models/space";
import { cn } from "@/utils/tailwind";
import { X } from "lucide-react-native";
import { Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

interface Option<T extends string> {
  value: T | null;
  label: string;
}

function FilterGroup<T extends string>({
  label,
  options,
  selected,
  onSelect,
}: {
  label: string;
  options: Option<T>[];
  selected: T | null;
  onSelect: (value: T | null) => void;
}) {
  return (
    <View className="gap-2" accessibilityRole="radiogroup" accessibilityLabel={label}>
      <Text className="text-[13px] font-semibold text-muted-foreground">{label}</Text>
      <View className="flex-row flex-wrap gap-2">
        {options.map((option) => {
          const active = option.value === selected;
          return (
            <Pressable
              key={option.value ?? "any"}
              onPress={() => onSelect(option.value)}
              accessibilityRole="radio"
              accessibilityLabel={option.label}
              accessibilityState={{ checked: active }}
              className={cn(
                "min-h-[40px] justify-center rounded-full border px-3.5 max-w-full",
                active ? "bg-foreground border-foreground" : "bg-muted border-border active:opacity-70",
              )}
            >
              <Text
                numberOfLines={1}
                className={cn(
                  "text-[14px] font-medium",
                  active ? "text-background" : "text-foreground",
                )}
              >
                {option.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

/** Filters of the corpus search (#283); each choice applies at once. */
export function SearchFiltersModal({
  visible,
  filters,
  spaces,
  onChange,
  onClear,
  onClose,
  spaceOnly = false,
}: {
  visible: boolean;
  filters: SearchFilters;
  spaces: Space[];
  /** Searching the device (#288): only the space filter exists there, type, language and period are hidden. */
  spaceOnly?: boolean;
  onChange: (next: SearchFilters) => void;
  onClear: () => void;
  onClose: () => void;
}) {
  const { translations } = useI18n();
  const insets = useSafeAreaInsets();
  const t = translations.search;
  const isWeb = Platform.OS === "web";

  return (
    <Modal
      visible={visible}
      transparent
      animationType={isWeb ? "fade" : "slide"}
      onRequestClose={onClose}
    >
      <View
        className={cn(
          "flex-1 bg-black/40",
          isWeb ? "items-center justify-center px-4" : "justify-end",
        )}
      >
        <Pressable
          onPress={onClose}
          style={StyleSheet.absoluteFill}
          accessibilityRole="button"
          accessibilityLabel={t.closeFilters}
        />
        <View
          style={!isWeb ? { paddingBottom: Math.max(insets.bottom, 16) } : undefined}
          className={cn(
            "bg-card border border-border shadow-float border-continuous overflow-hidden",
            isWeb
              ? "w-full max-w-[440px] max-h-[80vh] rounded-2xl"
              : "w-full max-h-[80%] rounded-t-3xl",
          )}
        >
          <View className="flex-row items-center justify-between px-5 py-3.5 border-b border-border/60">
            <Text className="text-[17px] font-semibold text-foreground">{t.filters}</Text>
            <View className="flex-row items-center gap-1">
              <Pressable
                onPress={onClear}
                accessibilityRole="button"
                className="h-9 px-3 rounded-xl justify-center active:bg-muted"
              >
                <Text className="text-[14px] font-medium text-muted-foreground">
                  {t.clearFilters}
                </Text>
              </Pressable>
              <Pressable
                onPress={onClose}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={t.closeFilters}
                className="w-9 h-9 rounded-xl items-center justify-center active:bg-muted"
              >
                <Icon icon={X} className="w-4.5 h-4.5 text-foreground" />
              </Pressable>
            </View>
          </View>
          <ScrollView contentContainerClassName="px-5 py-4 gap-5">
            {!spaceOnly && (
            <FilterGroup
              label={t.filterType}
              selected={filters.type}
              onSelect={(type) => onChange({ ...filters, type })}
              options={[
                { value: null, label: t.any },
                { value: "pdf", label: t.typePdf },
                { value: "image", label: t.typeImage },
                { value: "word", label: t.typeWord },
                { value: "presentation", label: t.typePresentation },
                { value: "spreadsheet", label: t.typeSpreadsheet },
                { value: "text", label: t.typeText },
              ]}
            />
            )}
            {!spaceOnly && (
            <FilterGroup
              label={t.filterLanguage}
              selected={filters.language}
              onSelect={(language) => onChange({ ...filters, language })}
              options={[
                { value: null, label: t.anyLanguage },
                { value: "fr", label: t.languageFr },
                { value: "en", label: t.languageEn },
              ]}
            />
            )}
            {!spaceOnly && (
            <FilterGroup
              label={t.filterPeriod}
              selected={filters.period}
              onSelect={(period) => onChange({ ...filters, period })}
              options={[
                { value: null, label: t.anyPeriod },
                { value: "week", label: t.periodWeek },
                { value: "month", label: t.periodMonth },
                { value: "year", label: t.periodYear },
              ]}
            />
            )}
            {spaces.length > 0 && (
              <FilterGroup
                label={t.filterSpace}
                selected={filters.spaceId}
                onSelect={(spaceId) => onChange({ ...filters, spaceId })}
                options={[
                  { value: null, label: t.any },
                  ...spaces.map((space) => ({ value: space.id, label: space.name })),
                ]}
              />
            )}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}
