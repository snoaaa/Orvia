import { Icon } from "@/components/icon";
import { useI18n } from "@/i18n";
import type { Space } from "@/models/space";
import { cn } from "@/utils/tailwind";
import { useSpacesViewModel } from "@/view-models";
import { FolderOpen, Search, X } from "lucide-react-native";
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

/** The list is only mounted (and fetched) while the picker is open. */
function SpaceList({ onSelect }: { onSelect: (space: Space) => void }) {
  const vm = useSpacesViewModel();
  const { translations, format } = useI18n();
  const t = translations.spaces;

  return (
    <>
      <View className="px-4 pt-3 pb-1">
        <View className="flex-row items-center gap-2 rounded-xl bg-muted px-3 py-2 border border-border/50">
          <Icon icon={Search} className="w-4 h-4 text-muted-foreground" />
          <TextInput
            value={vm.searchInput}
            onChangeText={vm.setSearchInput}
            maxLength={200}
            placeholder={t.searchPlaceholder}
            placeholderTextColor="#8E8E93"
            className="flex-1 text-[15px] text-foreground py-0.5"
          />
        </View>
      </View>

      {vm.isLoading ? (
        <View className="py-12 items-center justify-center">
          <ActivityIndicator size="small" />
        </View>
      ) : vm.error ? (
        <View className="px-6 py-10 items-center gap-2.5">
          <Text className="text-[14px] text-muted-foreground text-center">
            {vm.error === "forbidden" ? t.forbiddenDescription : t.errorDescription}
          </Text>
          {vm.error !== "forbidden" && (
            <Pressable
              onPress={() => void vm.retry()}
              accessibilityRole="button"
              className="rounded-xl bg-foreground px-4 py-2 active:opacity-80"
            >
              <Text className="text-[13px] font-medium text-background">{t.retry}</Text>
            </Pressable>
          )}
        </View>
      ) : (
        <FlatList
          data={vm.spaces}
          keyExtractor={(item) => item.id}
          keyboardShouldPersistTaps="handled"
          onEndReached={vm.loadMore}
          onEndReachedThreshold={0.4}
          contentContainerStyle={{ paddingBottom: 12 }}
          renderItem={({ item }) => (
            <Pressable
              onPress={() => onSelect(item)}
              accessibilityRole="button"
              accessibilityLabel={item.name}
              className="flex-row items-center gap-3 px-5 py-3 border-b border-border/30 active:bg-muted min-h-[54px]"
            >
              <View className="w-9 h-9 rounded-xl bg-secondary border border-border/50 items-center justify-center shrink-0">
                <Icon icon={FolderOpen} className="w-4 h-4 text-foreground" />
              </View>
              <View className="flex-1 min-w-0 gap-0.5">
                <Text numberOfLines={1} className="text-[15px] font-medium text-foreground">
                  {item.name}
                </Text>
                {item.description?.trim() ? (
                  <Text numberOfLines={1} className="text-[12px] text-muted-foreground">
                    {item.description.trim()}
                  </Text>
                ) : null}
              </View>
            </Pressable>
          )}
          ListEmptyComponent={
            <View className="px-6 py-10 items-center">
              <Text className="text-[15px] font-medium text-foreground text-center">
                {vm.isSearching
                  ? format(t.emptySearch, { query: vm.searchInput.trim() })
                  : t.emptyTitle}
              </Text>
            </View>
          }
          ListFooterComponent={
            vm.isLoadingMore ? (
              <View className="py-3">
                <ActivityIndicator size="small" />
              </View>
            ) : undefined
          }
        />
      )}
    </>
  );
}

/**
 * Asks which space an import goes into. Unlike the chat space filter, there is
 * no "All spaces" row: a document always belongs to exactly one space.
 */
export function ImportSpacePickerModal({
  visible,
  onSelect,
  onClose,
}: {
  visible: boolean;
  onSelect: (space: Space) => void;
  onClose: () => void;
}) {
  const { translations } = useI18n();
  const insets = useSafeAreaInsets();
  const isWeb = Platform.OS === "web";
  const t = translations.documents.import;

  if (!visible) return null;

  return (
    <Modal
      visible
      transparent
      animationType={isWeb ? "fade" : "slide"}
      onRequestClose={onClose}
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
            onPress={onClose}
            style={StyleSheet.absoluteFill}
            accessibilityRole="button"
            accessibilityLabel={t.cancel}
          />
          <View
            style={!isWeb ? { paddingBottom: Math.max(insets.bottom, 16) } : undefined}
            className={cn(
              "bg-card border border-border overflow-hidden",
              isWeb
                ? "w-full max-w-[440px] max-h-[75vh] rounded-2xl"
                : "w-full max-h-[78%] rounded-t-3xl",
            )}
          >
            <View className="flex-row items-center justify-between px-5 py-3.5 border-b border-border/60">
              <View className="flex-1 min-w-0 pr-3">
                <Text className="text-[17px] font-semibold text-foreground">
                  {t.chooseSpaceTitle}
                </Text>
                <Text className="text-[12px] text-muted-foreground">{t.chooseSpaceSubtitle}</Text>
              </View>
              <Pressable
                onPress={onClose}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={t.cancel}
                className="w-9 h-9 rounded-xl items-center justify-center active:bg-muted"
              >
                <Icon icon={X} className="w-4.5 h-4.5 text-foreground" />
              </Pressable>
            </View>
            <SpaceList onSelect={onSelect} />
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
