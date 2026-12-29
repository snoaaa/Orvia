import {
  ChatActionsSheetModal,
  ChatRowContextMenu,
  ConversationSpaceFilterModal,
  DeleteChatConfirmModal,
  RenameChatModal,
} from "@/components/chat";
import { Icon } from "@/components/icon";
import { Image } from "@/components/tw";
import { useI18n } from "@/i18n";
import type { ChatSummary } from "@/models/chat";
import type { Space } from "@/models/space";
import { useChatsViewModel, useDrawer } from "@/view-models";
import { Color, Link, Stack, useRouter } from "expo-router";
import type { LucideIcon } from "lucide-react-native";
import {
  AlertCircle,
  ArrowLeft,
  ChevronRight,
  KeyRound,
  Lock,
  Menu,
  MessageSquare,
  MoreHorizontal,
  Search,
  SlidersHorizontal,
  SquarePen,
  X,
} from "lucide-react-native";
import { OfflineReason } from "@/components/offline-reason";
import { useNetworkAction } from "@/view-models/use-network-action";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";

function ChatRow({
  item,
  subtitle,
  openLabel,
  renameLabel,
  deleteLabel,
  moreActionsLabel,
  onSelect,
  onOpen,
  onRename,
  onDelete,
  onOpenMenu,
}: {
  item: ChatSummary;
  subtitle: string;
  openLabel: string;
  renameLabel: string;
  deleteLabel: string;
  moreActionsLabel: string;
  onSelect: () => void;
  onOpen: () => void;
  onRename: () => void;
  onDelete: () => void;
  onOpenMenu: () => void;
}) {
  if (Platform.OS === "ios") {
    return (
      <Link
        href={{ pathname: "/", params: { conversationId: item.id } }}
        asChild
      >
        <Link.Trigger>
          <Pressable
            onPress={onSelect}
            className="flex-row items-center px-5 py-4 border-b border-border/35 active:bg-card"
          >
            <View className="flex-1 min-w-0 gap-0.5 mr-3">
              <Text
                numberOfLines={1}
                className="text-[17px] text-foreground"
                selectable
              >
                {item.title}
              </Text>
              <Text
                numberOfLines={1}
                className="text-[13px] text-muted-foreground"
              >
                {subtitle}
              </Text>
            </View>
            <Image
              source="sf:chevron.right"
              className="w-2.5 h-4 font-medium text-muted-foreground"
            />
          </Pressable>
        </Link.Trigger>

        <Link.Menu>
          <Link.MenuAction
            title={openLabel}
            icon="bubble.left.and.bubble.right"
            onPress={onOpen}
          />
          <Link.MenuAction title={renameLabel} icon="pencil" onPress={onRename} />
          <Link.MenuAction
            title={deleteLabel}
            icon="trash"
            destructive
            onPress={onDelete}
          />
        </Link.Menu>
      </Link>
    );
  }

  if (Platform.OS === "web") {
    return (
      <ChatRowContextMenu
        openLabel={openLabel}
        renameLabel={renameLabel}
        deleteLabel={deleteLabel}
        onOpen={onOpen}
        onRename={onRename}
        onDelete={onDelete}
      >
        <View className="flex-row items-center border-b border-border/35 hover:bg-accent/35">
          <Link
            href={{ pathname: "/", params: { conversationId: item.id } }}
            asChild
          >
            <Pressable
              onPress={onSelect}
              className="flex-1 min-w-0 flex-row items-center pl-5 pr-2 py-4 active:bg-card"
            >
              <View className="flex-1 min-w-0 gap-0.5 mr-2">
                <Text
                  numberOfLines={1}
                  className="text-[17px] text-foreground"
                  selectable
                >
                  {item.title}
                </Text>
                <Text
                  numberOfLines={1}
                  className="text-[13px] text-muted-foreground"
                >
                  {subtitle}
                </Text>
              </View>
              <Icon
                icon={ChevronRight}
                className="w-3.5 h-4 text-muted-foreground mr-1"
              />
            </Pressable>
          </Link>

          <Pressable
            onPress={onOpenMenu}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={moreActionsLabel}
            className="p-2.5 mr-3 rounded-lg hover:bg-accent active:bg-muted"
          >
            <Icon
              icon={MoreHorizontal}
              className="w-4 h-4 text-muted-foreground"
            />
          </Pressable>
        </View>
      </ChatRowContextMenu>
    );
  }

  return (
    <View className="flex-row items-center border-b border-border/35">
      <Pressable
        onPress={onOpen}
        onLongPress={onOpenMenu}
        className="flex-1 min-w-0 flex-row items-center pl-5 pr-2 py-4 active:bg-card"
      >
        <View className="flex-1 min-w-0 gap-0.5 mr-2">
          <Text
            numberOfLines={1}
            className="text-[17px] text-foreground"
            selectable
          >
            {item.title}
          </Text>
          <Text
            numberOfLines={1}
            className="text-[13px] text-muted-foreground"
          >
            {subtitle}
          </Text>
        </View>
        <Icon
          icon={ChevronRight}
          className="w-3.5 h-4 text-muted-foreground mr-1"
        />
      </Pressable>

      <Pressable
        onPress={onOpenMenu}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel={moreActionsLabel}
        className="p-2.5 mr-3 rounded-lg active:bg-muted"
      >
        <Icon icon={MoreHorizontal} className="w-4 h-4 text-muted-foreground" />
      </Pressable>
    </View>
  );
}

function EmptySearch({ text }: { text: string }) {
  return (
    <View className="flex-1 items-center justify-center pt-28 gap-3 px-8">
      <Icon icon={Search} className="w-10 h-10 text-muted-foreground" />
      <Text className="text-[17px] text-muted-foreground text-center">
        {text}
      </Text>
    </View>
  );
}

export function ChatsView() {
  const vm = useChatsViewModel();
  const { renameChat, deleteChat, mutatingId, dismissActionError } = vm;
  const { selectConversation, triggerNewChat } = useDrawer();
  const { translations, format } = useI18n();
  const router = useRouter();
  const editGate = useNetworkAction("renameChat");

  const [renameTarget, setRenameTarget] = useState<ChatSummary | null>(null);
  const [actionsTarget, setActionsTarget] = useState<ChatSummary | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ChatSummary | null>(null);
  const [spaceFilterOpen, setSpaceFilterOpen] = useState(false);
  const transitionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (transitionTimerRef.current) {
        clearTimeout(transitionTimerRef.current);
      }
    };
  }, []);

  const scheduleAfterSheetDismiss = useCallback((callback: () => void) => {
    if (transitionTimerRef.current) {
      clearTimeout(transitionTimerRef.current);
      transitionTimerRef.current = null;
    }
    if (Platform.OS === "ios") {
      transitionTimerRef.current = setTimeout(() => {
        transitionTimerRef.current = null;
        callback();
      }, 160);
      return;
    }
    callback();
  }, []);

  const formatTimeAgo = useCallback(
    (daysAgo: number) => {
      if (daysAgo <= 0) {
        return translations.chats.today;
      }
      if (daysAgo < 7) {
        return format(
          daysAgo === 1 ? translations.chats.dayAgo : translations.chats.daysAgo,
          { count: daysAgo },
        );
      }
      const weeks = Math.round(daysAgo / 7);
      return format(
        weeks === 1 ? translations.chats.weekAgo : translations.chats.weeksAgo,
        { count: weeks },
      );
    },
    [format, translations.chats],
  );

  const formatRowSubtitle = useCallback(
    (item: ChatSummary) => {
      const parts = [formatTimeAgo(item.daysAgo)];
      if (item.spaceName?.trim()) {
        parts.push(item.spaceName.trim());
      }
      if (typeof item.messageCount === "number" && item.messageCount > 0) {
        parts.push(
          item.messageCount === 1
            ? translations.chats.singleMessage
            : format(translations.chats.messagesCount, {
                count: item.messageCount,
              }),
        );
      }
      return parts.join(" · ");
    },
    [formatTimeAgo, format, translations.chats],
  );

  const handleOpenChat = useCallback(
    (chat: ChatSummary) => {
      selectConversation(chat.id);
      router.navigate({
        pathname: "/",
        params: { conversationId: chat.id },
      });
    },
    [selectConversation, router],
  );

  const handleComposeNewChat = useCallback(() => {
    triggerNewChat();
    router.navigate("/");
  }, [triggerNewChat, router]);

  const handleRenameRequest = useCallback(
    (chat: ChatSummary, fromSheet = false) => {
      if (editGate.blocked) return;
      dismissActionError();
      if (fromSheet) {
        scheduleAfterSheetDismiss(() => setRenameTarget(chat));
        return;
      }
      setRenameTarget(chat);
    },
    [dismissActionError, scheduleAfterSheetDismiss, editGate.blocked],
  );

  const handleDeleteRequest = useCallback(
    (chat: ChatSummary, fromSheet = false) => {
      if (editGate.blocked) return;
      dismissActionError();
      if (fromSheet) {
        scheduleAfterSheetDismiss(() => setDeleteTarget(chat));
        return;
      }
      setDeleteTarget(chat);
    },
    [dismissActionError, scheduleAfterSheetDismiss, editGate.blocked],
  );

  const selectedSpace = useMemo(
    () => vm.spaces.find((s) => s.id === vm.selectedSpaceId) ?? null,
    [vm.spaces, vm.selectedSpaceId],
  );

  const renderListHeader = () => {
    const showSpaceBanner = Boolean(selectedSpace && Platform.OS !== "web");
    const showErrorBanner = Boolean(vm.actionError);
    const showOfflineReason = editGate.blocked;
    if (!showSpaceBanner && !showErrorBanner && !showOfflineReason) return undefined;

    return (
      <View>
        {showOfflineReason && <OfflineReason reason={editGate.reason} className="bg-muted/40 py-2" />}
        {showSpaceBanner && selectedSpace && (
          <View className="flex-row items-center justify-between px-4 py-2 bg-muted/40 border-b border-border/40">
            <Text
              numberOfLines={1}
              className="text-[13px] font-medium text-muted-foreground flex-1 mr-2"
            >
              {selectedSpace.name}
            </Text>
            <Pressable
              onPress={() => vm.setSelectedSpaceId(null)}
              hitSlop={8}
              className="flex-row items-center gap-1 rounded-full bg-card border border-border px-2.5 py-1 active:opacity-70"
            >
              <Icon icon={X} className="w-3 h-3 text-foreground" />
              <Text className="text-[12px] font-medium text-foreground">
                {translations.chats.allChats}
              </Text>
            </Pressable>
          </View>
        )}

        {showErrorBanner && vm.actionError && (
          <View className="mx-4 mt-2.5 mb-1 rounded-xl bg-muted border border-border px-3.5 py-2.5 flex-row items-center gap-2.5">
            <Icon icon={AlertCircle} className="w-4 h-4 text-foreground" />
            <Text className="flex-1 text-[13px] text-foreground">
              {vm.actionError}
            </Text>
            <Pressable onPress={dismissActionError} hitSlop={8}>
              <Icon icon={X} className="w-4 h-4 text-muted-foreground" />
            </Pressable>
          </View>
        )}
      </View>
    );
  };

  const renderStateBody = () => {
    if (vm.status === "loading") {
      return (
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          automaticallyAdjustContentInsets
          contentContainerClassName="flex-grow items-center justify-center px-8 py-20"
        >
          <ActivityIndicator size="large" />
        </ScrollView>
      );
    }

    if (vm.status !== "ready") {
      let StateIcon: LucideIcon = AlertCircle;
      let title = translations.chats.errorTitle;
      let description = translations.chats.errorDescription;
      let showRetry = true;

      if (vm.status === "unauthorized") {
        StateIcon = KeyRound;
        title = translations.chats.unauthorizedTitle;
        description = translations.chats.unauthorizedDescription;
      } else if (vm.status === "forbidden") {
        StateIcon = Lock;
        title = translations.chats.forbiddenTitle;
        description = translations.chats.forbiddenDescription;
        showRetry = false;
      }

      return (
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          automaticallyAdjustContentInsets
          contentContainerClassName="flex-grow items-center justify-center px-8 py-20"
        >
          <View className="w-14 h-14 rounded-2xl bg-muted border border-border items-center justify-center mb-4">
            <Icon icon={StateIcon} className="w-6 h-6 text-foreground" />
          </View>
          <Text className="text-[18px] font-semibold text-foreground text-center">
            {title}
          </Text>
          <Text className="text-[14px] text-muted-foreground text-center mt-1.5 leading-relaxed max-w-[300px]">
            {description}
          </Text>
          {showRetry && (
            <Pressable
              onPress={vm.retry}
              className="mt-6 rounded-xl bg-foreground px-5 py-2.5 active:opacity-80"
            >
              <Text className="text-[14px] font-medium text-background">
                {translations.chats.retry}
              </Text>
            </Pressable>
          )}
        </ScrollView>
      );
    }

    return (
      <FlatList
        data={vm.chats}
        keyExtractor={(item) => item.id}
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustContentInsets
        automaticallyAdjustsScrollIndicatorInsets
        automaticallyAdjustKeyboardInsets
        contentContainerClassName="android:pb-safe pb-6 flex-grow"
        refreshControl={
          <RefreshControl refreshing={vm.refreshing} onRefresh={vm.refresh} />
        }
        ListHeaderComponent={renderListHeader()}
        renderItem={({ item }) => (
          <ChatRow
            item={item}
            subtitle={formatRowSubtitle(item)}
            openLabel={translations.nav.openChat}
            renameLabel={translations.nav.rename}
            deleteLabel={translations.nav.delete}
            moreActionsLabel={translations.chats.moreActionsLabel}
            onSelect={() => selectConversation(item.id)}
            onOpen={() => handleOpenChat(item)}
            onRename={() => handleRenameRequest(item)}
            onDelete={() => handleDeleteRequest(item)}
            onOpenMenu={() => setActionsTarget(item)}
          />
        )}
        ListEmptyComponent={
          vm.search.trim() ? (
            <EmptySearch
              text={format(translations.chats.emptySearch, {
                query: vm.search.trim(),
              })}
            />
          ) : (
            <View className="flex-1 items-center justify-center px-8 pt-24 pb-12 gap-2.5">
              <View className="w-14 h-14 rounded-2xl bg-muted border border-border items-center justify-center mb-2">
                <Icon
                  icon={MessageSquare}
                  className="w-6 h-6 text-muted-foreground"
                />
              </View>
              <Text className="text-[17px] font-semibold text-foreground text-center">
                {translations.chats.emptyTitle}
              </Text>
              <Text className="text-[14px] text-muted-foreground text-center max-w-[280px] leading-relaxed">
                {translations.chats.emptyDescription}
              </Text>
              <Pressable
                onPress={handleComposeNewChat}
                className="mt-4 rounded-xl bg-foreground px-5 py-2.5 active:opacity-80"
              >
                <Text className="text-[14px] font-medium text-background">
                  {translations.nav.newChat}
                </Text>
              </Pressable>
            </View>
          )
        }
        ListFooterComponent={
          vm.hasMore ? (
            <View className="py-4 items-center">
              <Pressable
                onPress={vm.loadMore}
                disabled={vm.loadingMore}
                className="rounded-xl bg-muted border border-border px-5 py-2.5 active:opacity-75"
              >
                <Text className="text-[14px] font-medium text-foreground">
                  {vm.loadingMore
                    ? translations.chats.loadingMore
                    : translations.chats.loadMore}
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
      {Platform.OS === "web" && (
        <View className="border-b border-border/60 bg-background">
          <View className="flex-row items-center justify-between px-4 py-3 gap-3">
            <View className="flex-row items-center gap-3">
              <Pressable
                onPress={() => router.navigate("/")}
                className="w-8 h-8 rounded-lg items-center justify-center hover:bg-accent active:opacity-70"
              >
                <Icon icon={ArrowLeft} className="w-4 h-4 text-foreground" />
              </Pressable>
              <Text className="text-[17px] font-semibold text-foreground">
                {translations.nav.chats}
              </Text>
            </View>
            <View className="flex-row items-center gap-2">
              {vm.spaces.length > 0 && (
                <Pressable
                  onPress={() => setSpaceFilterOpen(true)}
                  accessibilityRole="button"
                  accessibilityLabel={translations.chats.filterBySpace}
                  className="flex-row items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1.5 hover:bg-muted active:opacity-80"
                >
                  <Icon
                    icon={SlidersHorizontal}
                    className="w-3.5 h-3.5 text-foreground"
                  />
                  <Text className="text-[13px] font-medium text-foreground">
                    {selectedSpace?.name ?? translations.chats.allChats}
                  </Text>
                </Pressable>
              )}
              <Pressable
                onPress={handleComposeNewChat}
                accessibilityRole="button"
                accessibilityLabel={translations.nav.newChat}
                className="w-8 h-8 rounded-lg items-center justify-center hover:bg-accent active:opacity-70"
              >
                <Icon icon={SquarePen} className="w-4 h-4 text-foreground" />
              </Pressable>
            </View>
          </View>

          {vm.status !== "unauthorized" && vm.status !== "forbidden" && (
            <View className="px-4 pb-3">
              <View className="flex-row items-center gap-2 rounded-xl bg-muted px-3.5 py-2 border border-border/50">
                <Icon icon={Search} className="w-4 h-4 text-muted-foreground" />
                <TextInput
                  value={vm.search}
                  onChangeText={vm.setSearch}
                  maxLength={200}
                  placeholder={translations.chats.searchPlaceholder}
                  placeholderTextColor="#8E8E93"
                  returnKeyType="search"
                  className="flex-1 text-[15px] text-foreground py-0.5"
                />
                {vm.search.length > 0 && (
                  <Pressable
                    onPress={() => vm.setSearch("")}
                    hitSlop={8}
                    className="p-0.5 rounded-full active:opacity-60"
                  >
                    <Icon icon={X} className="w-4 h-4 text-muted-foreground" />
                  </Pressable>
                )}
              </View>
            </View>
          )}
        </View>
      )}

      {renderStateBody()}

      {Platform.OS !== "web" && (
        <>
          <Stack.SearchBar
            placeholder={translations.chats.searchPlaceholder}
            hideWhenScrolling={false}
            onChangeText={(e) => vm.setSearch(e.nativeEvent.text)}
            onCancelButtonPress={() => vm.setSearch("")}
          />

          <LeftToolbar />
          <RightToolbar
            spaces={vm.spaces}
            selectedSpaceId={vm.selectedSpaceId}
            setSelectedSpaceId={vm.setSelectedSpaceId}
            onOpenSpaceModal={() => setSpaceFilterOpen(true)}
            onNewChat={handleComposeNewChat}
          />
          <BottomToolbar onNewChat={handleComposeNewChat} />
        </>
      )}

      <RenameChatModal
        visible={renameTarget !== null}
        chatId={renameTarget?.id ?? null}
        initialTitle={renameTarget?.title ?? ""}
        busy={Boolean(renameTarget && mutatingId === renameTarget.id)}
        errorMessage={vm.actionError}
        onClose={() => {
          dismissActionError();
          setRenameTarget(null);
        }}
        onConfirm={renameChat}
      />

      <ChatActionsSheetModal
        visible={actionsTarget !== null}
        chatTitle={actionsTarget?.title ?? ""}
        onClose={() => setActionsTarget(null)}
        onOpen={() => {
          if (actionsTarget) handleOpenChat(actionsTarget);
        }}
        onRename={() => {
          if (actionsTarget) handleRenameRequest(actionsTarget, true);
        }}
        onDelete={() => {
          if (actionsTarget) handleDeleteRequest(actionsTarget, true);
        }}
      />

      <DeleteChatConfirmModal
        visible={deleteTarget !== null}
        chatTitle={deleteTarget?.title ?? ""}
        busy={Boolean(deleteTarget && mutatingId === deleteTarget.id)}
        errorMessage={vm.actionError}
        onClose={() => {
          dismissActionError();
          setDeleteTarget(null);
        }}
        onConfirm={() =>
          deleteTarget ? deleteChat(deleteTarget.id) : false
        }
      />

      <ConversationSpaceFilterModal
        visible={spaceFilterOpen}
        spaces={vm.spaces}
        selectedSpaceId={vm.selectedSpaceId}
        onSelectSpace={vm.setSelectedSpaceId}
        onClose={() => setSpaceFilterOpen(false)}
      />
    </View>
  );
}

function LeftToolbar() {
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

function RightToolbar({
  spaces,
  selectedSpaceId,
  setSelectedSpaceId,
  onOpenSpaceModal,
  onNewChat,
}: {
  spaces: Space[];
  selectedSpaceId: string | null;
  setSelectedSpaceId: (spaceId: string | null) => void;
  onOpenSpaceModal: () => void;
  onNewChat: () => void;
}) {
  const { translations } = useI18n();

  if (process.env.EXPO_OS === "android") {
    return (
      <Stack.Toolbar placement="right" asChild>
        <View className="flex-row items-center gap-1 -mr-1">
          {spaces.length > 0 && (
            <Pressable
              onPress={onOpenSpaceModal}
              accessibilityLabel={translations.chats.filterBySpace}
              accessibilityRole="button"
              className="p-2 active:opacity-60"
            >
              <Icon
                icon={SlidersHorizontal}
                className="w-5 h-5 text-foreground"
              />
            </Pressable>
          )}
          <Pressable
            onPress={onNewChat}
            accessibilityLabel={translations.nav.newChat}
            accessibilityRole="button"
            className="p-2 active:opacity-60"
          >
            <Icon icon={SquarePen} className="w-5 h-5 text-foreground" />
          </Pressable>
        </View>
      </Stack.Toolbar>
    );
  }

  return (
    <Stack.Toolbar placement="right">
      <Stack.Toolbar.Menu icon="line.horizontal.3.decrease">
        <Stack.Toolbar.Menu inline>
          <Stack.Toolbar.MenuAction
            icon="bubble.left.and.bubble.right"
            isOn={selectedSpaceId === null}
            onPress={() => setSelectedSpaceId(null)}
          >
            {translations.chats.allChats}
          </Stack.Toolbar.MenuAction>
          {spaces.map((space) => (
            <Stack.Toolbar.MenuAction
              key={space.id}
              icon="folder"
              isOn={selectedSpaceId === space.id}
              onPress={() => setSelectedSpaceId(space.id)}
            >
              {space.name}
            </Stack.Toolbar.MenuAction>
          ))}
        </Stack.Toolbar.Menu>
      </Stack.Toolbar.Menu>
    </Stack.Toolbar>
  );
}

function BottomToolbar({ onNewChat }: { onNewChat: () => void }) {
  if (Platform.OS !== "ios") {
    return null;
  }

  return (
    <Stack.Toolbar placement="bottom">
      <Stack.Toolbar.SearchBarSlot separateBackground />
      <Stack.Toolbar.Button
        tintColor={Color.ios.label}
        icon="square.and.pencil"
        onPress={onNewChat}
        separateBackground
      />
    </Stack.Toolbar>
  );
}
