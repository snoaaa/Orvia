import { Icon } from "@/components/icon";
import { useI18n } from "@/i18n";
import { CONVERSATION_TITLE_MAX_LENGTH } from "@/models/chat";
import type { Space } from "@/models/space";
import { normalizeConversationTitle } from "@/utils/chat-helpers";
import { cn } from "@/utils/tailwind";
import {
  AlertCircle,
  Check,
  FolderOpen,
  Layers,
  MessageSquare,
  Pencil,
  Trash2,
  X,
} from "lucide-react-native";
import { useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useCSSVariable } from "uniwind";

export function RenameChatModal({
  visible,
  chatId,
  initialTitle,
  busy,
  errorMessage,
  onClose,
  onConfirm,
}: {
  visible: boolean;
  chatId: string | null;
  initialTitle: string;
  busy?: boolean;
  errorMessage?: string | null;
  onClose: () => void;
  onConfirm: (chatId: string, newTitle: string) => Promise<boolean> | boolean;
}) {
  const { translations } = useI18n();
  const isWeb = Platform.OS === "web";
  const insets = useSafeAreaInsets();
  const [spinnerColor] = useCSSVariable(["--app-background"]) as string[];

  const [submitting, setSubmitting] = useState(false);
  const [draft, setDraft] = useState<{
    forChatId: string | null;
    title: string;
    localError: string | null;
  }>({
    forChatId: chatId,
    title: initialTitle,
    localError: null,
  });

  const activeDraft =
    draft.forChatId === chatId
      ? draft
      : { forChatId: chatId, title: initialTitle, localError: null };

  const isBusy = Boolean(busy || submitting);
  const displayError = activeDraft.localError ?? errorMessage ?? null;

  const handleClose = () => {
    if (isBusy) return;
    setDraft({ forChatId: null, title: "", localError: null });
    onClose();
  };

  const handleSave = async () => {
    if (!chatId || isBusy) return;
    const clean = normalizeConversationTitle(activeDraft.title);
    if (!clean) {
      setDraft({
        ...activeDraft,
        localError: translations.chats.renameEmptyError,
      });
      return;
    }

    setSubmitting(true);
    setDraft({ ...activeDraft, localError: null });
    const ok = await onConfirm(chatId, clean);
    setSubmitting(false);

    if (ok) {
      setDraft({ forChatId: null, title: "", localError: null });
      onClose();
    }
  };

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
            accessibilityLabel={translations.chats.cancel}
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
                ? "w-full max-w-[440px] rounded-2xl"
                : "w-full rounded-t-3xl",
            )}
          >
            {!isWeb && (
              <View className="items-center pt-2.5 pb-1">
                <View className="w-9 h-1 rounded-full bg-border" />
              </View>
            )}

            <View className="flex-row items-center justify-between px-5 py-3.5 border-b border-border/60">
              <View className="flex-row items-center gap-2 flex-1 min-w-0">
                <View className="w-7 h-7 rounded-lg bg-muted border border-border/70 items-center justify-center">
                  <Icon icon={Pencil} className="w-3.5 h-3.5 text-foreground" />
                </View>
                <Text
                  numberOfLines={1}
                  className="text-[17px] font-semibold text-foreground"
                >
                  {translations.chats.renameTitle}
                </Text>
              </View>
              <Pressable
                onPress={handleClose}
                disabled={isBusy}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={translations.chat.dismiss}
                className="w-9 h-9 rounded-xl items-center justify-center active:bg-muted"
              >
                <Icon icon={X} className="w-4.5 h-4.5 text-foreground" />
              </Pressable>
            </View>

            <View className="px-5 py-4 gap-3">
              <TextInput
                value={activeDraft.title}
                onChangeText={(nextTitle) =>
                  setDraft({
                    forChatId: chatId,
                    title: nextTitle,
                    localError: null,
                  })
                }
                placeholder={translations.chats.renamePlaceholder}
                placeholderTextColor="#8E8E93"
                maxLength={CONVERSATION_TITLE_MAX_LENGTH}
                editable={!isBusy}
                autoFocus
                returnKeyType="done"
                onSubmitEditing={() => void handleSave()}
                className="min-h-[46px] rounded-xl border border-border bg-muted/40 px-3.5 py-2.5 text-[15px] text-foreground"
              />

              {activeDraft.title.length >= CONVERSATION_TITLE_MAX_LENGTH - 30 && (
                <Text className="text-[11px] text-muted-foreground text-right">
                  {activeDraft.title.length}/{CONVERSATION_TITLE_MAX_LENGTH}
                </Text>
              )}

              {displayError && (
                <View className="rounded-xl bg-muted border border-border px-3 py-2.5 flex-row items-start gap-2">
                  <View className="mt-0.5">
                    <Icon
                      icon={AlertCircle}
                      className="w-4 h-4 text-foreground"
                    />
                  </View>
                  <Text className="flex-1 text-[13px] text-foreground">
                    {displayError}
                  </Text>
                </View>
              )}
            </View>

            <View
              className={cn(
                "px-5 pt-3 border-t border-border/60 flex-row items-center gap-2.5",
                isWeb ? "pb-5" : "pb-2",
              )}
            >
              <Pressable
                onPress={handleClose}
                disabled={isBusy}
                accessibilityRole="button"
                className="min-h-[44px] flex-1 items-center justify-center rounded-xl border border-border bg-card px-4 py-2.5 active:bg-muted"
              >
                <Text className="text-[14px] font-medium text-foreground">
                  {translations.chats.cancel}
                </Text>
              </Pressable>
              <Pressable
                onPress={() => void handleSave()}
                disabled={isBusy || !activeDraft.title.trim()}
                accessibilityRole="button"
                className={cn(
                  "min-h-[44px] flex-1 flex-row items-center justify-center gap-2 rounded-xl bg-foreground px-4 py-2.5 active:opacity-80",
                  (isBusy || !activeDraft.title.trim()) && "opacity-45",
                )}
              >
                {isBusy && (
                  <ActivityIndicator size="small" color={spinnerColor} />
                )}
                <Text className="text-[14px] font-semibold text-background">
                  {translations.chats.ok}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

export function DeleteChatConfirmModal({
  visible,
  chatTitle,
  busy,
  errorMessage,
  onClose,
  onConfirm,
}: {
  visible: boolean;
  chatTitle: string;
  busy?: boolean;
  errorMessage?: string | null;
  onClose: () => void;
  onConfirm: () => Promise<boolean> | boolean;
}) {
  const { translations, format } = useI18n();
  const isWeb = Platform.OS === "web";
  const insets = useSafeAreaInsets();
  const [spinnerColor] = useCSSVariable(["--app-background"]) as string[];
  const [submitting, setSubmitting] = useState(false);

  const isBusy = Boolean(busy || submitting);

  const handleClose = () => {
    if (isBusy) return;
    onClose();
  };

  const handleConfirm = async () => {
    if (isBusy) return;
    setSubmitting(true);
    const ok = await onConfirm();
    setSubmitting(false);
    if (ok) {
      onClose();
    }
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType={isWeb ? "fade" : "slide"}
      onRequestClose={handleClose}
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
          accessibilityLabel={translations.chats.cancel}
        />
        <View
          style={
            !isWeb
              ? { paddingBottom: Math.max(insets.bottom, 16) }
              : undefined
          }
          className={cn(
            "bg-card border border-border shadow-float border-continuous overflow-hidden",
            isWeb ? "w-full max-w-[400px] rounded-2xl" : "w-full rounded-t-3xl",
          )}
        >
          {!isWeb && (
            <View className="items-center pt-2.5 pb-1">
              <View className="w-9 h-1 rounded-full bg-border" />
            </View>
          )}
          <View className="px-5 pt-4 pb-5 gap-3">
            <Text className="text-[17px] font-semibold text-foreground">
              {translations.chats.deleteTitle}
            </Text>
            <Text className="text-[14px] text-foreground">
              {format(translations.chats.deleteConfirm, { title: chatTitle })}
            </Text>
            <Text className="text-[13px] text-muted-foreground leading-snug">
              {translations.chats.deleteConfirmHint}
            </Text>

            {errorMessage && (
              <View className="rounded-xl bg-muted border border-border px-3 py-2 flex-row items-start gap-2">
                <View className="mt-0.5">
                  <Icon
                    icon={AlertCircle}
                    className="w-4 h-4 text-foreground"
                  />
                </View>
                <Text className="flex-1 text-[13px] text-foreground">
                  {errorMessage}
                </Text>
              </View>
            )}

            <View className="flex-row items-center gap-2.5 pt-2">
              <Pressable
                onPress={handleClose}
                disabled={isBusy}
                accessibilityRole="button"
                className="min-h-[42px] flex-1 items-center justify-center rounded-xl border border-border bg-card px-4 active:bg-muted"
              >
                <Text className="text-[14px] font-medium text-foreground">
                  {translations.chats.cancel}
                </Text>
              </Pressable>
              <Pressable
                onPress={() => void handleConfirm()}
                disabled={isBusy}
                accessibilityRole="button"
                className={cn(
                  "min-h-[42px] flex-1 flex-row items-center justify-center gap-2 rounded-xl bg-red-600 px-4 active:opacity-85",
                  isBusy && "opacity-50",
                )}
              >
                {isBusy && <ActivityIndicator size="small" color={spinnerColor} />}
                <Text className="text-[14px] font-semibold text-white">
                  {translations.nav.delete}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </View>
    </Modal>
  );
}

export function ChatActionsSheetModal({
  visible,
  chatTitle,
  onClose,
  onOpen,
  onRename,
  onDelete,
}: {
  visible: boolean;
  chatTitle: string;
  onClose: () => void;
  onOpen: () => void;
  onRename: () => void;
  onDelete: () => void;
}) {
  const { translations } = useI18n();
  const isWeb = Platform.OS === "web";
  const insets = useSafeAreaInsets();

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
          accessibilityLabel={translations.chats.cancel}
        />
        <View
          style={
            !isWeb
              ? { paddingBottom: Math.max(insets.bottom, 16) }
              : undefined
          }
          className={cn(
            "bg-card border border-border shadow-float border-continuous overflow-hidden",
            isWeb ? "w-full max-w-[360px] rounded-2xl" : "w-full rounded-t-3xl",
          )}
        >
          {!isWeb && (
            <View className="items-center pt-2.5 pb-1">
              <View className="w-9 h-1 rounded-full bg-border" />
            </View>
          )}
          <View className="px-5 py-3.5 border-b border-border/60 flex-row items-center justify-between gap-3">
            <Text
              numberOfLines={1}
              className="flex-1 text-[15px] font-semibold text-foreground"
            >
              {chatTitle}
            </Text>
            <Pressable
              onPress={onClose}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={translations.chats.cancel}
              className="w-8 h-8 rounded-lg items-center justify-center active:bg-muted"
            >
              <Icon icon={X} className="w-4 h-4 text-foreground" />
            </Pressable>
          </View>

          <View className="p-2.5 gap-1">
            <Pressable
              onPress={() => {
                onClose();
                onOpen();
              }}
              accessibilityRole="button"
              className="flex-row items-center gap-3 px-3.5 py-3 rounded-xl active:bg-muted"
            >
              <Icon icon={MessageSquare} className="w-4.5 h-4.5 text-foreground" />
              <Text className="text-[15px] font-medium text-foreground">
                {translations.nav.openChat}
              </Text>
            </Pressable>

            <Pressable
              onPress={() => {
                onClose();
                onRename();
              }}
              accessibilityRole="button"
              className="flex-row items-center gap-3 px-3.5 py-3 rounded-xl active:bg-muted"
            >
              <Icon icon={Pencil} className="w-4.5 h-4.5 text-foreground" />
              <Text className="text-[15px] font-medium text-foreground">
                {translations.nav.rename}
              </Text>
            </Pressable>

            <Pressable
              onPress={() => {
                onClose();
                onDelete();
              }}
              accessibilityRole="button"
              className="flex-row items-center gap-3 px-3.5 py-3 rounded-xl active:bg-red-500/10"
            >
              <Icon icon={Trash2} className="w-4.5 h-4.5 text-red-500" />
              <Text className="text-[15px] font-medium text-red-500">
                {translations.nav.delete}
              </Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

export function ConversationSpaceFilterModal({
  visible,
  spaces,
  selectedSpaceId,
  onSelectSpace,
  onClose,
}: {
  visible: boolean;
  spaces: Space[];
  selectedSpaceId: string | null;
  onSelectSpace: (spaceId: string | null) => void;
  onClose: () => void;
}) {
  const { translations } = useI18n();
  const isWeb = Platform.OS === "web";
  const insets = useSafeAreaInsets();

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
              ? "w-full max-w-[420px] max-h-[75vh] rounded-2xl"
              : "w-full max-h-[75%] rounded-t-3xl",
          )}
        >
          {!isWeb && (
            <View className="items-center pt-2.5 pb-1">
              <View className="w-9 h-1 rounded-full bg-border" />
            </View>
          )}

          <View className="flex-row items-center justify-between px-5 py-3.5 border-b border-border/60">
            <Text className="text-[17px] font-semibold text-foreground">
              {translations.chats.filterBySpace}
            </Text>
            <Pressable
              onPress={onClose}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={translations.chat.dismiss}
              className="w-9 h-9 rounded-xl items-center justify-center active:bg-muted"
            >
              <Icon icon={X} className="w-4.5 h-4.5 text-foreground" />
            </Pressable>
          </View>

          <ScrollView contentContainerClassName="p-3 gap-1.5">
            <Pressable
              onPress={() => {
                onSelectSpace(null);
                onClose();
              }}
              accessibilityRole="button"
              className={cn(
                "min-h-[46px] flex-row items-center justify-between rounded-xl px-3.5 py-2.5 border",
                selectedSpaceId === null
                  ? "bg-muted border-foreground"
                  : "bg-card border-border/60 active:bg-muted/60",
              )}
            >
              <View className="flex-row items-center gap-2.5 flex-1 min-w-0">
                <Icon icon={Layers} className="w-4 h-4 text-foreground" />
                <Text className="text-[15px] font-medium text-foreground">
                  {translations.chats.allChats}
                </Text>
              </View>
              {selectedSpaceId === null && (
                <Icon icon={Check} className="w-4 h-4 text-foreground" />
              )}
            </Pressable>

            {spaces.map((space) => {
              const active = selectedSpaceId === space.id;
              return (
                <Pressable
                  key={space.id}
                  onPress={() => {
                    onSelectSpace(space.id);
                    onClose();
                  }}
                  accessibilityRole="button"
                  className={cn(
                    "min-h-[46px] flex-row items-center justify-between rounded-xl px-3.5 py-2.5 border",
                    active
                      ? "bg-muted border-foreground"
                      : "bg-card border-border/60 active:bg-muted/60",
                  )}
                >
                  <View className="flex-row items-center gap-2.5 flex-1 min-w-0">
                    <Icon
                      icon={FolderOpen}
                      className="w-4 h-4 text-muted-foreground"
                    />
                    <Text
                      numberOfLines={1}
                      className="text-[15px] font-medium text-foreground flex-1"
                    >
                      {space.name}
                    </Text>
                  </View>
                  {active && (
                    <Icon icon={Check} className="w-4 h-4 text-foreground" />
                  )}
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}
