import "@/global.css";

import {
  ChatActionsSheetModal,
  DeleteChatConfirmModal,
  RenameChatModal,
} from "@/components/chat";
import { Icon } from "@/components/icon";
import { TouchableGlass } from "@/components/touchable-glass";
import { SafeAreaView } from "@/components/tw";
import { useI18n } from "@/i18n";
import type { ChatSummary } from "@/models/chat";
import { cn } from "@/utils/tailwind";
import { useAppSession, useDrawer, useDrawerViewModel } from "@/view-models";
import { PERMISSIONS } from "@/utils/permissions";
import type { Href } from "expo-router";
import { Plus } from "lucide-react-native";

import React, { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";

function DrawerNavItem({
  label,
  onPress,
}: {
  label: string;
  onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      className="px-4 py-3 mx-2 rounded-[10px] active:bg-muted"
    >
      <Text className="text-base text-foreground">{label}</Text>
    </Pressable>
  );
}

function DrawerChatItem({
  title,
  onPress,
  onLongPress,
  active,
}: {
  title: string;
  onPress: () => void;
  onLongPress?: () => void;
  active?: boolean;
}) {
  return (
    <Pressable
      onPress={onPress}
      onLongPress={onLongPress}
      className={cn(
        `px-4 py-2.5 mx-2 rounded-[10px] active:bg-accent`,
        active && "bg-muted",
      )}
    >
      <Text
        numberOfLines={1}
        className={cn(
          `text-[15px]`,
          active ? "text-foreground" : "text-muted-foreground",
        )}
      >
        {title}
      </Text>
    </Pressable>
  );
}

export function DrawerContent({
  onNavigate,
  onOpenModal,
}: {
  onNavigate: (path: Href) => void;
  onOpenModal: (path: Href) => void;
}) {
  const {
    chats,
    isLoading,
    activeChatId,
    mutatingId,
    actionError,
    dismissActionError,
    userDisplayName,
    userInitials,
    renameChat,
    deleteChat,
  } = useDrawerViewModel();
  const { selectConversation, triggerNewChat } = useDrawer();
  const { translations } = useI18n();
  const session = useAppSession();
  const canUseAr = session.hasPermission(PERMISSIONS.AR_USE);
  const [actionTarget, setActionTarget] = useState<ChatSummary | null>(null);
  const [renameTarget, setRenameTarget] = useState<ChatSummary | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ChatSummary | null>(null);
  const transitionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (transitionTimerRef.current) {
        clearTimeout(transitionTimerRef.current);
      }
    };
  }, []);

  const scheduleAfterSheetDismiss = (callback: () => void) => {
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
  };

  return (
    <SafeAreaView
      // NOTE: Some issue with uniwind that prevents updates for this component.
      className="flex-1"
      edges={["top", "bottom", "left"]}
    >
      {/* Header */}
      <View className="px-4 pt-2 pb-3">
        <Text className="text-[28px] font-bold text-foreground">
          {translations.nav.chat}
        </Text>
      </View>

      {/* Nav + Chat history */}
      <ScrollView
        className="flex-1"
        contentContainerStyle={{ paddingBottom: 8 }}
      >
        <DrawerNavItem
          label={translations.nav.chats}
          onPress={() => onNavigate("/chats")}
        />
        <DrawerNavItem
          label={translations.nav.search}
          onPress={() => onOpenModal("/search")}
        />
        <DrawerNavItem
          label={translations.nav.spaces}
          onPress={() => onNavigate("/spaces")}
        />
        <DrawerNavItem
          label={translations.nav.documents}
          onPress={() => onOpenModal("/documents")}
        />
        {canUseAr ? (
          <DrawerNavItem
            label={translations.nav.ar}
            onPress={() => onNavigate("/ar")}
          />
        ) : null}
        <DrawerNavItem
          label={translations.nav.settings}
          onPress={() => {
            if (process.env.EXPO_OS === "android") {
              onNavigate("/(settings)/settings");
            }
            onOpenModal("/(settings)/settings");
          }}
        />

        {/* Recents */}
        <Text className="text-[13px] font-semibold text-muted-foreground px-6 pt-5 pb-1.5">
          {translations.nav.recents}
        </Text>
        {chats.length === 0 ? (
          isLoading ? (
            <View className="px-6 py-3 items-start">
              <ActivityIndicator size="small" />
            </View>
          ) : (
            <Text className="text-[14px] text-muted-foreground/70 px-6 py-2">
              {translations.nav.emptyRecents}
            </Text>
          )
        ) : (
          chats.map((chat) => (
            <DrawerChatItem
              key={chat.id}
              title={chat.title}
              active={chat.id === activeChatId}
              onPress={() => {
                selectConversation(chat.id);
                onNavigate("/");
              }}
              onLongPress={() => setActionTarget(chat)}
            />
          ))
        )}
      </ScrollView>

      {/* Footer */}
      <View
        className="flex-row items-center px-4 py-3 border-t border-border"
        style={{ borderTopWidth: StyleSheet.hairlineWidth }}
      >
        <TouchableGlass
          onPress={() => onOpenModal("/(settings)/settings")}
          className="rounded-full p-2 flex-row items-center gap-2.5 active:opacity-60"
        >
          <View className="w-8 h-8 rounded-full bg-muted items-center justify-center">
            <Text className="text-[13px] font-semibold text-foreground">
              {userInitials}
            </Text>
          </View>
          <Text className="text-sm text-foreground">{userDisplayName}</Text>
        </TouchableGlass>
        <View className="flex-1" />
        <TouchableGlass
          onPress={() => {
            triggerNewChat();
            onNavigate("/");
          }}
          accessibilityLabel={translations.nav.newChat}
          accessibilityRole="button"
          className="w-10 h-10 rounded-full bg-foreground active:bg-muted items-center justify-center"
        >
          <Icon icon={Plus} className="w-6 h-6 text-background" />
        </TouchableGlass>
      </View>

      <ChatActionsSheetModal
        visible={actionTarget !== null}
        chatTitle={actionTarget?.title ?? ""}
        onClose={() => setActionTarget(null)}
        onOpen={() => {
          if (!actionTarget) return;
          selectConversation(actionTarget.id);
          onNavigate("/");
        }}
        onRename={() => {
          const target = actionTarget;
          if (!target) return;
          dismissActionError();
          scheduleAfterSheetDismiss(() => setRenameTarget(target));
        }}
        onDelete={() => {
          const target = actionTarget;
          if (!target) return;
          dismissActionError();
          scheduleAfterSheetDismiss(() => setDeleteTarget(target));
        }}
      />

      <RenameChatModal
        visible={renameTarget !== null}
        chatId={renameTarget?.id ?? null}
        initialTitle={renameTarget?.title ?? ""}
        busy={Boolean(renameTarget && mutatingId === renameTarget.id)}
        errorMessage={actionError}
        onClose={() => {
          dismissActionError();
          setRenameTarget(null);
        }}
        onConfirm={renameChat}
      />

      <DeleteChatConfirmModal
        visible={deleteTarget !== null}
        chatTitle={deleteTarget?.title ?? ""}
        busy={Boolean(deleteTarget && mutatingId === deleteTarget.id)}
        errorMessage={actionError}
        onClose={() => {
          dismissActionError();
          setDeleteTarget(null);
        }}
        onConfirm={() =>
          deleteTarget ? deleteChat(deleteTarget.id) : false
        }
      />
    </SafeAreaView>
  );
}
