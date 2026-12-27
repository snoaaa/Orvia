import { Icon } from "@/components/icon";
import { useI18n } from "@/i18n";
import type { Space } from "@/models/space";
import { useDrawer, useSpacesViewModel } from "@/view-models";
import { Stack, useRouter } from "expo-router";
import type { LucideIcon } from "lucide-react-native";
import {
  AlertCircle,
  ArrowLeft,
  ChevronRight,
  FolderOpen,
  KeyRound,
  Lock,
  Menu,
  Search,
  X,
} from "lucide-react-native";
import {
  ActivityIndicator,
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  Text,
  TextInput,
  View,
} from "react-native";

function LeftDrawerToolbar() {
  const { openDrawer } = useDrawer();
  const { translations } = useI18n();

  if (process.env.EXPO_OS === "android") {
    return (
      <Stack.Toolbar placement="left" asChild>
        <Pressable
          onPress={openDrawer}
          accessibilityLabel={translations.nav.openDrawerLabel}
          accessibilityRole="button"
          className="p-2 -ml-1 active:opacity-60"
        >
          <Icon icon={Menu} className="w-6 h-6 text-foreground" />
        </Pressable>
      </Stack.Toolbar>
    );
  }
  return (
    <Stack.Toolbar placement="left">
      <Stack.Toolbar.Button icon="list.bullet" onPress={openDrawer} />
    </Stack.Toolbar>
  );
}

function SpaceRow({ item, onPress }: { item: Space; onPress: () => void }) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={item.name}
      className="flex-row items-center px-5 py-3.5 gap-3.5 active:bg-muted/60 border-b border-border/40"
    >
      <View className="w-10 h-10 rounded-xl bg-muted border border-border/60 items-center justify-center shrink-0">
        <Icon icon={FolderOpen} className="w-4.5 h-4.5 text-foreground" />
      </View>
      <View className="flex-1 min-w-0 gap-0.5">
        <Text numberOfLines={1} className="text-[16px] font-medium text-foreground">
          {item.name}
        </Text>
        {item.description?.trim() ? (
          <Text numberOfLines={1} className="text-[13px] text-muted-foreground">
            {item.description.trim()}
          </Text>
        ) : null}
      </View>
      <Icon icon={ChevronRight} className="w-4 h-4 text-muted-foreground shrink-0" />
    </Pressable>
  );
}

export function SpacesView() {
  const vm = useSpacesViewModel();
  const { translations, format } = useI18n();
  const router = useRouter();
  const t = translations.spaces;

  const handleGoBack = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/");
  };

  const openSpace = (space: Space) => {
    router.push({
      pathname: "/documents",
      params: { spaceId: space.id, spaceName: space.name },
    });
  };

  const renderBody = () => {
    if (vm.isLoading) {
      return (
        <View className="flex-1 items-center justify-center py-20">
          <ActivityIndicator size="large" />
        </View>
      );
    }

    if (vm.error) {
      let StateIcon: LucideIcon = AlertCircle;
      let title = t.errorTitle;
      let description = t.errorDescription;
      let showRetry = true;
      if (vm.error === "unauthenticated") {
        StateIcon = KeyRound;
        title = t.unauthorizedTitle;
        description = t.unauthorizedDescription;
      } else if (vm.error === "forbidden") {
        StateIcon = Lock;
        title = t.forbiddenTitle;
        description = t.forbiddenDescription;
        showRetry = false;
      }
      return (
        <View className="flex-1 items-center justify-center px-8">
          <View className="w-14 h-14 rounded-2xl bg-muted border border-border items-center justify-center mb-4">
            <Icon icon={StateIcon} className="w-6 h-6 text-foreground" />
          </View>
          <Text className="text-[18px] font-semibold text-foreground text-center">{title}</Text>
          <Text className="text-[14px] text-muted-foreground text-center mt-1.5 leading-relaxed max-w-[300px]">
            {description}
          </Text>
          {showRetry && (
            <Pressable
              onPress={() => void vm.retry()}
              accessibilityRole="button"
              accessibilityLabel={t.retry}
              className="mt-6 rounded-xl bg-foreground px-5 py-2.5 active:opacity-80"
            >
              <Text className="text-[14px] font-medium text-background">{t.retry}</Text>
            </Pressable>
          )}
        </View>
      );
    }

    return (
      <FlatList
        data={vm.spaces}
        keyExtractor={(item) => item.id}
        contentContainerClassName="pb-10 flex-grow"
        refreshControl={
          <RefreshControl refreshing={vm.isRefreshing} onRefresh={() => void vm.refresh()} />
        }
        renderItem={({ item }) => <SpaceRow item={item} onPress={() => openSpace(item)} />}
        ListEmptyComponent={
          <View className="flex-1 items-center justify-center px-8 py-20">
            <View className="w-14 h-14 rounded-2xl bg-muted border border-border items-center justify-center mb-4">
              <Icon
                icon={vm.isSearching ? Search : FolderOpen}
                className="w-6 h-6 text-muted-foreground"
              />
            </View>
            <Text className="text-[17px] font-semibold text-foreground text-center">
              {vm.isSearching
                ? format(t.emptySearch, { query: vm.searchInput.trim() })
                : t.emptyTitle}
            </Text>
            {!vm.isSearching && (
              <Text className="text-[14px] text-muted-foreground text-center mt-1.5 max-w-[280px]">
                {t.emptyDescription}
              </Text>
            )}
          </View>
        }
        ListFooterComponent={
          vm.hasMore ? (
            <View className="py-4 items-center gap-2">
              {vm.loadMoreError && (
                <Text className="text-[13px] text-muted-foreground text-center px-4">
                  {t.loadMoreError}
                </Text>
              )}
              <Pressable
                onPress={vm.loadMore}
                disabled={vm.isLoadingMore}
                accessibilityRole="button"
                accessibilityLabel={vm.loadMoreError ? t.retry : t.loadMore}
                className="rounded-xl bg-muted border border-border px-5 py-2.5 active:opacity-75"
              >
                <Text className="text-[14px] font-medium text-foreground">
                  {vm.isLoadingMore ? t.loadingMore : vm.loadMoreError ? t.retry : t.loadMore}
                </Text>
              </Pressable>
            </View>
          ) : undefined
        }
      />
    );
  };

  const showSearch = vm.error !== "unauthenticated" && vm.error !== "forbidden";

  return (
    <View className="flex-1 bg-background">
      {Platform.OS !== "web" ? (
        <>
          <Stack.Screen options={{ title: t.title }} />
          <LeftDrawerToolbar />
        </>
      ) : (
        <View className="flex-row items-center gap-3 px-4 py-3 border-b border-border/60 bg-background">
          <Pressable
            onPress={handleGoBack}
            accessibilityRole="button"
            accessibilityLabel={translations.viewer.goBack}
            className="w-8 h-8 rounded-lg items-center justify-center hover:bg-accent active:opacity-70"
          >
            <Icon icon={ArrowLeft} className="w-4 h-4 text-foreground" />
          </Pressable>
          <Text className="text-[17px] font-semibold text-foreground">{t.title}</Text>
        </View>
      )}

      {showSearch && (
        <View className="px-4 pt-3 pb-2.5 border-b border-border/50 bg-background">
          <View className="flex-row items-center gap-2 rounded-xl bg-muted px-3.5 py-2 border border-border/50">
            <Icon icon={Search} className="w-4 h-4 text-muted-foreground" />
            <TextInput
              value={vm.searchInput}
              onChangeText={vm.setSearchInput}
              maxLength={100}
              placeholder={t.searchPlaceholder}
              placeholderTextColor="#8E8E93"
              returnKeyType="search"
              className="flex-1 text-[15px] text-foreground py-0.5"
            />
            {vm.searchInput.length > 0 && (
              <Pressable
                onPress={() => vm.setSearchInput("")}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={t.clearSearch}
                className="p-0.5 rounded-full active:opacity-60"
              >
                <Icon icon={X} className="w-4 h-4 text-muted-foreground" />
              </Pressable>
            )}
          </View>
        </View>
      )}

      {renderBody()}
    </View>
  );
}
