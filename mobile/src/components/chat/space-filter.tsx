import { Icon } from "@/components/icon";
import { useI18n } from "@/i18n";
import { cn } from "@/utils/tailwind";
import {
  Check,
  ChevronDown,
  FolderOpen,
  Layers,
  RefreshCw,
  Search,
  X,
} from "lucide-react-native";
import { useMemo, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useChatContext } from "./chat-context";

export function SpaceFilterChip({
  onOpenPicker,
  compact = false,
}: {
  onOpenPicker: () => void;
  compact?: boolean;
}) {
  const { spaceFilter, isGenerating } = useChatContext();
  const { translations } = useI18n();

  if (!spaceFilter) return null;

  const selected = spaceFilter.selectedSpace;
  const hasSelection = Boolean(spaceFilter.selectedSpaceId);
  const label = selected
    ? selected.name
    : hasSelection
      ? translations.chat.filterBySpace
      : translations.chat.allSpaces;

  return (
    <View className="flex-row items-center gap-1.5">
      <Pressable
        onPress={onOpenPicker}
        disabled={isGenerating}
        hitSlop={6}
        accessibilityRole="button"
        accessibilityLabel={`${translations.chat.filterBySpace}: ${label}`}
        className={cn(
          "flex-row items-center gap-1.5 rounded-full border transition-colors",
          compact ? "h-7 px-2.5" : "min-h-[32px] px-3 py-1",
          hasSelection
            ? "bg-foreground border-foreground"
            : "bg-card/90 border-border/80 active:bg-muted",
          isGenerating && "opacity-60",
        )}
      >
        <Icon
          icon={Layers}
          className={cn(
            "w-3.5 h-3.5",
            hasSelection ? "text-background" : "text-muted-foreground",
          )}
        />
        <Text
          numberOfLines={1}
          className={cn(
            "text-[12px] font-medium max-w-[180px]",
            hasSelection ? "text-background" : "text-foreground",
          )}
        >
          {label}
        </Text>
        {!hasSelection && (
          <Icon icon={ChevronDown} className="w-3 h-3 text-muted-foreground" />
        )}
      </Pressable>

      {hasSelection && (
        <Pressable
          onPress={() => spaceFilter.selectSpace(null)}
          disabled={isGenerating}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={translations.chat.clearSpaceFilter}
          className={cn(
            "items-center justify-center rounded-full bg-muted border border-border active:opacity-70",
            compact ? "w-6 h-6" : "w-7 h-7",
          )}
        >
          <Icon icon={X} className="w-3 h-3 text-foreground" />
        </Pressable>
      )}
    </View>
  );
}

export function SpaceFilterBar({ onOpenPicker }: { onOpenPicker: () => void }) {
  const { spaceFilter } = useChatContext();
  if (!spaceFilter) return null;

  return (
    <View className="px-3 pb-1 flex-row items-center">
      <SpaceFilterChip onOpenPicker={onOpenPicker} />
    </View>
  );
}

export function SpacePickerModal({
  visible,
  onClose,
}: {
  visible: boolean;
  onClose: () => void;
}) {
  const { spaceFilter } = useChatContext();
  const { translations, format } = useI18n();
  const insets = useSafeAreaInsets();
  const [search, setSearch] = useState("");

  const spaces = spaceFilter?.spaces;
  const filteredSpaces = useMemo(() => {
    const list = spaces ?? [];
    const q = search.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        (s.description?.toLowerCase().includes(q) ?? false),
    );
  }, [spaces, search]);

  if (!spaceFilter) return null;

  const handleClose = () => {
    setSearch("");
    onClose();
  };

  const handleSelect = (spaceId: string | null) => {
    spaceFilter.selectSpace(spaceId);
    handleClose();
  };

  const isWeb = Platform.OS === "web";

  return (
    <Modal
      visible={visible}
      transparent
      animationType={isWeb ? "fade" : "slide"}
      onRequestClose={handleClose}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        className="flex-1"
      >
        <View
          className={cn(
            "flex-1 bg-black/40",
            isWeb ? "items-center justify-center px-4" : "justify-end",
          )}
        >
          <Pressable
            onPress={handleClose}
            style={StyleSheet.absoluteFill}
            accessibilityRole="button"
            accessibilityLabel={translations.chat.dismiss}
          />
          <View
            style={
              !isWeb
                ? { paddingBottom: Math.max(insets.bottom, 16) }
                : undefined
            }
            className={cn(
              "bg-card border border-border shadow-float border-continuous overflow-hidden",
              isWeb
                ? "w-full max-w-[440px] max-h-[75vh] rounded-2xl"
                : "w-full max-h-[78%] rounded-t-3xl",
            )}
          >
          {/* Sheet handle on native */}
          {!isWeb && (
            <View className="items-center pt-2.5 pb-1">
              <View className="w-9 h-1 rounded-full bg-border" />
            </View>
          )}

          {/* Header */}
          <View className="flex-row items-center justify-between px-5 py-3.5 border-b border-border/60">
            <Text className="text-[17px] font-semibold text-foreground">
              {translations.chat.selectSpaceTitle}
            </Text>
            <View className="flex-row items-center gap-1">
              <Pressable
                onPress={spaceFilter.refreshSpaces}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={translations.chat.retry}
                className="w-9 h-9 rounded-xl items-center justify-center active:bg-muted"
              >
                <Icon icon={RefreshCw} className="w-4 h-4 text-muted-foreground" />
              </Pressable>
              <Pressable
                onPress={handleClose}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={translations.chat.dismiss}
                className="w-9 h-9 rounded-xl items-center justify-center active:bg-muted"
              >
                <Icon icon={X} className="w-4.5 h-4.5 text-foreground" />
              </Pressable>
            </View>
          </View>

          {/* Search input when user has more than 5 spaces */}
          {spaceFilter.spaces.length > 5 && (
            <View className="px-4 pt-3 pb-1">
              <View className="flex-row items-center gap-2 rounded-xl bg-muted px-3 py-2 border border-border/50">
                <Icon icon={Search} className="w-4 h-4 text-muted-foreground" />
                <TextInput
                  value={search}
                  onChangeText={setSearch}
                  placeholder={translations.chat.searchSpacesPlaceholder}
                  placeholderTextColor="#8E8E93"
                  className="flex-1 text-[15px] text-foreground py-0.5"
                />
                {search.length > 0 && (
                  <Pressable onPress={() => setSearch("")} hitSlop={8}>
                    <Icon icon={X} className="w-4 h-4 text-muted-foreground" />
                  </Pressable>
                )}
              </View>
            </View>
          )}

          {/* All authorized spaces option */}
          {!search.trim() && (
            <Pressable
              onPress={() => handleSelect(null)}
              accessibilityRole="button"
              className="flex-row items-center gap-3 px-5 py-3.5 border-b border-border/40 active:bg-muted min-h-[56px]"
            >
              <View className="w-9 h-9 rounded-xl bg-muted border border-border/60 items-center justify-center shrink-0">
                <Icon icon={Layers} className="w-4 h-4 text-foreground" />
              </View>
              <View className="flex-1 min-w-0">
                <Text className="text-[15px] font-medium text-foreground">
                  {translations.chat.allSpaces}
                </Text>
                <Text className="text-[12px] text-muted-foreground" numberOfLines={1}>
                  {translations.chat.allSpacesSubtitle}
                </Text>
              </View>
              {spaceFilter.selectedSpaceId === null && (
                <Icon icon={Check} className="w-4.5 h-4.5 text-foreground shrink-0" />
              )}
            </Pressable>
          )}

          {/* Body: Loading / Error / Empty / Space List */}
          {spaceFilter.isLoading ? (
            <View className="py-12 items-center justify-center">
              <ActivityIndicator size="small" />
            </View>
          ) : spaceFilter.error ? (
            <View className="px-6 py-10 items-center gap-2.5">
              <Text className="text-[14px] text-muted-foreground text-center">
                {spaceFilter.error}
              </Text>
              <Pressable
                onPress={spaceFilter.refreshSpaces}
                className="rounded-xl bg-foreground px-4 py-2 active:opacity-80"
              >
                <Text className="text-[13px] font-medium text-background">
                  {translations.chat.retry}
                </Text>
              </Pressable>
            </View>
          ) : (
            <FlatList
              data={filteredSpaces}
              keyExtractor={(item) => item.id}
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={{ paddingBottom: 12 }}
              renderItem={({ item }) => {
                const active = spaceFilter.selectedSpaceId === item.id;
                return (
                  <Pressable
                    onPress={() => handleSelect(item.id)}
                    accessibilityRole="button"
                    className="flex-row items-center gap-3 px-5 py-3 border-b border-border/30 active:bg-muted min-h-[54px]"
                  >
                    <View className="w-9 h-9 rounded-xl bg-secondary border border-border/50 items-center justify-center shrink-0">
                      <Icon icon={FolderOpen} className="w-4 h-4 text-foreground" />
                    </View>
                    <View className="flex-1 min-w-0 gap-0.5">
                      <Text
                        numberOfLines={1}
                        className="text-[15px] font-medium text-foreground"
                      >
                        {item.name}
                      </Text>
                      {(item.description || item.language) && (
                        <Text
                          numberOfLines={1}
                          className="text-[12px] text-muted-foreground"
                        >
                          {[item.language?.toUpperCase(), item.description]
                            .filter(Boolean)
                            .join(" · ")}
                        </Text>
                      )}
                    </View>
                    {active && (
                      <Icon icon={Check} className="w-4.5 h-4.5 text-foreground shrink-0" />
                    )}
                  </Pressable>
                );
              }}
              ListEmptyComponent={
                <View className="px-6 py-10 items-center gap-1.5">
                  <Text className="text-[15px] font-medium text-foreground text-center">
                    {search.trim()
                      ? format(translations.chat.noSpacesSearch, {
                          query: search.trim(),
                        })
                      : translations.chat.noSpacesTitle}
                  </Text>
                  {!search.trim() && (
                    <Text className="text-[13px] text-muted-foreground text-center">
                      {spaceFilter.requiresAuth
                        ? translations.chat.spacesAuthSubtitle
                        : translations.chat.noSpacesSubtitle}
                    </Text>
                  )}
                </View>
              }
            />
          )}
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
