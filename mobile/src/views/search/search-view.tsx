import { Icon } from "@/components/icon";
import { SearchFiltersModal } from "@/components/search";
import { OfflineReason } from "@/components/offline-reason";
import { useI18n } from "@/i18n";
import type { SearchErrorKind, SearchPassage, SearchResult } from "@/models/search";
import { SEARCH_MAX_LENGTH, buildSearchResultRoute, highlightMatches } from "@/utils/search-helpers";
import { useNetworkAction } from "@/view-models/use-network-action";
import { useSearchViewModel } from "@/view-models";
import { Stack, useRouter } from "expo-router";
import type { LucideIcon } from "lucide-react-native";
import {
  AlertCircle,
  ArrowLeft,
  ChevronRight,
  FileText,
  KeyRound,
  Lock,
  Search,
  SlidersHorizontal,
  WifiOff,
  X,
} from "lucide-react-native";
import { useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Keyboard,
  Platform,
  Pressable,
  Text,
  TextInput,
  View,
} from "react-native";

const ERROR_ICONS: Record<SearchErrorKind, LucideIcon> = {
  unauthenticated: KeyRound,
  forbidden: Lock,
  offline: WifiOff,
  tooMany: AlertCircle,
  unavailable: AlertCircle,
  generic: AlertCircle,
};

function HighlightedText({ text, query }: { text: string; query: string }) {
  return highlightMatches(text, query).map((part, index) =>
    part.match ? (
      <Text key={index} className="font-bold text-foreground underline">
        {part.text}
      </Text>
    ) : (
      part.text
    ),
  );
}

function StateMessage({
  icon,
  title,
  description,
  action,
}: {
  icon: LucideIcon;
  title: string;
  description?: string;
  action?: { label: string; onPress: () => void };
}) {
  return (
    <View className="flex-1 items-center justify-center px-8 py-16" accessibilityLiveRegion="polite">
      <View className="w-14 h-14 rounded-2xl bg-muted border border-border items-center justify-center mb-4">
        <Icon icon={icon} className="w-6 h-6 text-foreground" />
      </View>
      <Text className="text-[18px] font-semibold text-foreground text-center">{title}</Text>
      {description && (
        <Text className="text-[14px] text-muted-foreground text-center mt-1.5 leading-relaxed max-w-[300px]">
          {description}
        </Text>
      )}
      {action && (
        <Pressable
          onPress={action.onPress}
          accessibilityRole="button"
          className="mt-6 rounded-xl bg-foreground px-5 py-2.5 active:opacity-80"
        >
          <Text className="text-[14px] font-medium text-background">{action.label}</Text>
        </Pressable>
      )}
    </View>
  );
}

function ResultCard({
  result,
  query,
  onOpen,
}: {
  result: SearchResult;
  query: string;
  onOpen: (passage?: SearchPassage) => void;
}) {
  const { translations, format } = useI18n();
  const t = translations.search;
  const searchGate = useNetworkAction("onlineSearch");
  const hidden = result.passageCount - result.passages.length;

  return (
    <View className="mx-4 mt-3 rounded-2xl border border-border/60 bg-card overflow-hidden">
      <Pressable
        onPress={() => onOpen()}
        accessibilityRole="button"
        accessibilityLabel={format(t.openDocument, { title: result.title })}
        className="flex-row items-center gap-3 px-4 py-3 active:bg-muted/60"
      >
        <Icon icon={FileText} className="w-5 h-5 text-muted-foreground shrink-0" />
        <View className="flex-1 min-w-0 gap-0.5">
          <Text numberOfLines={2} className="text-[16px] font-semibold text-foreground">
            {result.title}
          </Text>
          <Text numberOfLines={1} className="text-[12px] text-muted-foreground">
            {result.passages.length === 0
              ? `${result.spaceName} · ${t.titleMatch}`
              : result.spaceName}
          </Text>
        </View>
        <Icon icon={ChevronRight} className="w-4 h-4 text-muted-foreground shrink-0" />
      </Pressable>
      {result.passages.map((passage, index) => (
        <Pressable
          key={index}
          onPress={() => onOpen(passage)}
          accessibilityRole="button"
          accessibilityHint={format(t.openAtPage, { page: passage.pageNumber })}
          className="px-4 py-3 gap-1 border-t border-border/40 active:bg-muted/60"
        >
          <Text numberOfLines={1} className="text-[12px] font-medium text-muted-foreground">
            {[format(translations.viewer.pageShort, { page: passage.pageNumber }), passage.sectionTitle]
              .filter(Boolean)
              .join(" · ")}
          </Text>
          <Text className="text-[14px] leading-5 text-foreground/80">
            <HighlightedText text={passage.excerpt} query={query} />
          </Text>
        </Pressable>
      ))}
      {hidden > 0 && (
        <Text className="px-4 py-2 text-[12px] text-muted-foreground border-t border-border/40">
          {format(t.morePassages, { count: hidden })}
        </Text>
      )}
    </View>
  );
}

export function SearchView() {
  const vm = useSearchViewModel();
  const { translations, format } = useI18n();
  const router = useRouter();
  const [filtersOpen, setFiltersOpen] = useState(false);
  const t = translations.search;
  const searchGate = useNetworkAction("onlineSearch");

  const errors: Record<SearchErrorKind, { title: string; description: string }> = {
    unauthenticated: { title: t.unauthorizedTitle, description: t.unauthorizedDescription },
    forbidden: { title: t.forbiddenTitle, description: t.forbiddenDescription },
    offline: { title: t.offlineTitle, description: t.offlineDescription },
    tooMany: { title: t.tooManyTitle, description: t.tooManyDescription },
    unavailable: { title: t.unavailableTitle, description: t.unavailableDescription },
    generic: { title: t.errorTitle, description: t.errorDescription },
  };

  const submit = () => {
    if (!vm.canSubmit || searchGate.blocked) return;
    Keyboard.dismiss();
    vm.submit();
  };

  const renderBody = () => {
    if (!vm.isSessionReady || vm.isSearching) {
      return (
        <View className="flex-1 items-center justify-center py-20">
          <ActivityIndicator size="large" accessibilityLabel={t.searching} />
        </View>
      );
    }
    if (vm.error) {
      return (
        <StateMessage
          icon={ERROR_ICONS[vm.error]}
          {...errors[vm.error]}
          action={
            vm.error === "forbidden"
              ? undefined
              : { label: t.retry, onPress: () => void vm.retry() }
          }
        />
      );
    }
    const query = vm.searchedText;
    if (query === null) {
      return <StateMessage icon={Search} title={t.startTitle} description={t.startDescription} />;
    }
    return (
      <FlatList
        data={vm.results}
        keyExtractor={(item) => item.documentId}
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="pb-10 flex-grow"
        renderItem={({ item }) => (
          <ResultCard
            result={item}
            query={query}
            onOpen={(passage) => router.push(buildSearchResultRoute(item, passage))}
          />
        )}
        ListHeaderComponent={
          vm.total > 0 ? (
            <Text
              accessibilityLiveRegion="polite"
              className="px-5 pt-3 text-[13px] text-muted-foreground"
            >
              {format(vm.total === 1 ? t.countOne : t.countMany, { count: vm.total })}
            </Text>
          ) : undefined
        }
        ListEmptyComponent={
          <StateMessage
            icon={Search}
            title={format(t.emptyTitle, { query })}
            description={vm.filterCount > 0 ? t.emptyFiltered : t.emptyDescription}
            action={
              vm.filterCount > 0 ? { label: t.clearFilters, onPress: vm.clearFilters } : undefined
            }
          />
        }
        ListFooterComponent={
          vm.hasMore ? (
            <View className="py-4 items-center gap-2">
              {vm.loadMoreFailed && (
                <Text className="text-[13px] text-muted-foreground text-center px-4">
                  {t.loadMoreError}
                </Text>
              )}
              <Pressable
                onPress={() => void vm.loadMore()}
                disabled={vm.isLoadingMore}
                accessibilityRole="button"
                className="rounded-xl bg-muted border border-border px-5 py-2.5 active:opacity-75"
              >
                <Text className="text-[14px] font-medium text-foreground">
                  {vm.isLoadingMore ? t.loadingMore : vm.loadMoreFailed ? t.retry : t.loadMore}
                </Text>
              </Pressable>
            </View>
          ) : undefined
        }
      />
    );
  };

  return (
    <View className="flex-1 bg-background">
      {Platform.OS !== "web" ? (
        <Stack.Screen options={{ title: t.title }} />
      ) : (
        <View className="flex-row items-center gap-3 px-4 py-3 border-b border-border/60 bg-background">
          <Pressable
            onPress={() => (router.canGoBack() ? router.back() : router.replace("/"))}
            accessibilityRole="button"
            accessibilityLabel={translations.viewer.goBack}
            className="w-8 h-8 rounded-lg items-center justify-center hover:bg-accent active:opacity-70"
          >
            <Icon icon={ArrowLeft} className="w-4 h-4 text-foreground" />
          </Pressable>
          <Text className="text-[17px] font-semibold text-foreground">{t.title}</Text>
        </View>
      )}

      <OfflineReason reason={searchGate.reason} className="bg-muted/40 py-2" />
      {vm.error !== "unauthenticated" && vm.error !== "forbidden" && (
        <View className="flex-row items-center gap-2 px-4 pt-3 pb-2.5 border-b border-border/50 bg-background">
          <View className="flex-1 flex-row items-center gap-2 rounded-xl bg-muted px-3.5 min-h-[44px] border border-border/50">
            <TextInput
              value={vm.text}
              onChangeText={vm.setText}
              onSubmitEditing={submit}
              autoFocus
              maxLength={SEARCH_MAX_LENGTH}
              placeholder={t.placeholder}
              accessibilityLabel={t.placeholder}
              placeholderTextColor="#8E8E93"
              returnKeyType="search"
              className="flex-1 text-[15px] text-foreground py-0.5"
            />
            {vm.text.length > 0 && (
              <Pressable
                onPress={vm.clearText}
                hitSlop={10}
                accessibilityRole="button"
                accessibilityLabel={t.clearText}
                className="p-0.5 rounded-full active:opacity-60"
              >
                <Icon icon={X} className="w-4 h-4 text-muted-foreground" />
              </Pressable>
            )}
          </View>
          <Pressable
            onPress={submit}
            disabled={!vm.canSubmit || searchGate.blocked}
            accessibilityRole="button"
            accessibilityLabel={t.submit}
            accessibilityState={{ disabled: !vm.canSubmit || searchGate.blocked }}
            className="w-11 h-11 rounded-xl bg-foreground items-center justify-center active:opacity-80 disabled:opacity-40"
          >
            <Icon icon={Search} className="w-5 h-5 text-background" />
          </Pressable>
          <Pressable
            onPress={() => {
              Keyboard.dismiss();
              setFiltersOpen(true);
            }}
            accessibilityRole="button"
            accessibilityLabel={
              vm.filterCount > 0 ? format(t.filtersActive, { count: vm.filterCount }) : t.filters
            }
            className="w-11 h-11 rounded-xl bg-muted border border-border items-center justify-center active:opacity-75"
          >
            <Icon icon={SlidersHorizontal} className="w-5 h-5 text-foreground" />
            {vm.filterCount > 0 && (
              <View className="absolute -top-1 -right-1 min-w-[18px] h-[18px] px-1 rounded-full bg-foreground items-center justify-center">
                <Text className="text-[11px] font-semibold text-background">{vm.filterCount}</Text>
              </View>
            )}
          </Pressable>
        </View>
      )}

      {renderBody()}

      <SearchFiltersModal
        visible={filtersOpen}
        filters={vm.filters}
        spaces={vm.spaces}
        onChange={vm.applyFilters}
        onClear={vm.clearFilters}
        onClose={() => setFiltersOpen(false)}
      />
    </View>
  );
}
