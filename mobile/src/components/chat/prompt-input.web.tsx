import { Icon } from "@/components/icon";
import { useI18n } from "@/i18n";
import { AlertCircle, ArrowUp, X } from "lucide-react-native";
import {
  Children,
  createContext,
  isValidElement,
  use,
  useMemo,
  type ReactNode,
} from "react";
import {
  ActivityIndicator,
  Pressable,
  Text,
  TextInput,
  View,
} from "react-native";

import { OfflineReason } from "@/components/offline-reason";
import { useNetworkAction } from "@/view-models/use-network-action";
import { useChatContext } from "./chat-context";
import { useConversationContext } from "./conversation";
import { SpaceFilterChip } from "./space-filter";

const PromptInputToolbarCtx = createContext<{
  actions: ReactNode[];
  onOpenSpacePicker?: () => void;
}>({ actions: [] });

function PromptInputError({
  message,
  onDismiss,
}: {
  message?: string;
  onDismiss?: () => void;
}) {
  const { translations } = useI18n();
  return (
    <View className="flex-row items-center gap-2 rounded-xl border border-border bg-card px-3 py-2 shadow-card">
      <Icon icon={AlertCircle} className="w-4 h-4 text-muted-foreground" />
      <Text className="flex-1 text-xs text-foreground" numberOfLines={2}>
        {message || translations.chat.errorGeneration}
      </Text>
      {onDismiss && (
        <Pressable
          onPress={onDismiss}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={translations.chat.dismiss}
          className="rounded-lg p-1 hover:bg-accent"
        >
          <Icon icon={X} className="w-3.5 h-3.5 text-muted-foreground" />
        </Pressable>
      )}
    </View>
  );
}

/**
 * Root container for the message composer matching Vercel chatbot design.
 * Centered max-w-4xl card with rounded-2xl border/shadow.
 */
export function PromptInput({
  children,
  onOpenSpacePicker,
}: {
  children: ReactNode;
  onOpenSpacePicker?: () => void;
}) {
  const { onPromptInputLayout } = useConversationContext();
  const { error, onDismissError } = useChatContext();
  const sendGate = useNetworkAction("send");

  const { actions, body } = useMemo(() => {
    const collectedActions: ReactNode[] = [];
    let collectedBody: ReactNode = null;

    Children.forEach(children, (child) => {
      if (isValidElement(child) && (child.type as unknown) === PromptInputBody) {
        collectedBody = child;
      } else if (child !== null && child !== undefined && typeof child !== "boolean") {
        collectedActions.push(child);
      }
    });

    return { actions: collectedActions, body: collectedBody };
  }, [children]);

  const toolbarCtx = useMemo(
    () => ({ actions, onOpenSpacePicker }),
    [actions, onOpenSpacePicker],
  );

  return (
    <PromptInputToolbarCtx value={toolbarCtx}>
      <View
        onLayout={onPromptInputLayout}
        className="sticky bottom-0 z-10 mx-auto flex w-full max-w-4xl gap-2 bg-background px-2 pb-3 md:px-4 md:pb-4"
      >
        {error && (
          <PromptInputError message={error.message} onDismiss={onDismissError} />
        )}
        <OfflineReason reason={sendGate.reason ?? sendGate.note} />
        <View className="flex w-full flex-col rounded-2xl border border-border/30 bg-card/70 shadow-composer transition-shadow duration-300 focus-within:shadow-composer-focus">
          {body}
        </View>
      </View>
    </PromptInputToolbarCtx>
  );
}

/**
 * Action button (e.g. attachments) in the composer footer.
 */
export function PromptInputAction({
  children,
  onPress,
}: {
  children: ReactNode;
  onPress?: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      className="flex h-7 w-7 items-center justify-center rounded-lg border border-border/40 transition-colors hover:bg-accent"
    >
      {children}
    </Pressable>
  );
}

/**
 * Container wrapping the textarea and the footer row with submit + tools.
 */
export function PromptInputBody({ children }: { children: ReactNode }) {
  const { actions, onOpenSpacePicker } = use(PromptInputToolbarCtx);

  const textarea: ReactNode[] = [];
  let submit: ReactNode = null;

  Children.forEach(children, (child) => {
    if (isValidElement(child) && (child.type as unknown) === PromptInputSubmit) {
      submit = child;
    } else {
      textarea.push(child);
    }
  });

  return (
    <View className="flex flex-col">
      {textarea}
      <View className="flex flex-row items-center justify-between px-3 pb-3">
        <View className="flex flex-row items-center gap-1.5">
          {actions}
          {onOpenSpacePicker && (
            <SpaceFilterChip onOpenPicker={onOpenSpacePicker} compact />
          )}
        </View>
        {submit}
      </View>
    </View>
  );
}

/**
 * Auto-growing text input matching Vercel chatbot's textarea.
 */
export function PromptInputTextarea({
  placeholder = "Chat with Agent...",
  maxLength = 4000,
}: {
  placeholder?: string;
  maxLength?: number;
}) {
  const { input, setInput, onSend, isGenerating, canSend } = useChatContext();
  const sendGate = useNetworkAction("send");

  return (
    <TextInput
      nativeID="composer"
      editable={canSend !== false}
      className="min-h-24 w-full bg-transparent px-4 pt-3.5 pb-1.5 text-[13px] leading-relaxed text-foreground placeholder:text-muted-foreground/35 outline-none"
      style={{ maxHeight: 200, resize: "none" } as any}
      value={input}
      onChangeText={setInput}
      placeholder={placeholder}
      placeholderTextColorClassName="tint-muted-foreground"
      multiline
      maxLength={maxLength}
      onKeyPress={(e) => {
        if (
          (e as any).nativeEvent.key === "Enter" &&
          !(e as any).nativeEvent.shiftKey &&
          !(e as any).nativeEvent.isComposing
        ) {
          e.preventDefault();
          if (!isGenerating && canSend !== false && !sendGate.blocked && input.trim()) {
            onSend();
          }
        }
      }}
    />
  );
}

/**
 * Submit button matching Vercel chatbot's send/stop button.
 */
export function PromptInputSubmit() {
  const { input, isGenerating, canSend, onSend, onStop } = useChatContext();
  const { translations } = useI18n();
  const sendGate = useNetworkAction("send");
  const disabled = !input.trim() || isGenerating || canSend === false || sendGate.blocked;

  if (isGenerating && onStop) {
    return (
      <Pressable
        onPress={onStop}
        accessibilityRole="button"
        accessibilityLabel={translations.chat.stopLabel}
        className="flex h-7 w-7 items-center justify-center rounded-xl bg-foreground transition-all duration-200 hover:opacity-85 active:scale-95"
      >
        <View className="h-3 w-3 rounded-[3px] bg-background" />
      </Pressable>
    );
  }

  return (
    <Pressable
      onPress={onSend}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={translations.chat.sendLabel}
      className={`flex h-7 w-7 items-center justify-center rounded-xl transition-all duration-200 ${
        disabled
          ? "bg-muted cursor-not-allowed"
          : "bg-foreground hover:opacity-85 active:scale-95"
      }`}
    >
      {isGenerating ? (
        <ActivityIndicator size="small" colorClassName="tint-background" />
      ) : (
        <ArrowUp
          size={16}
          strokeWidth={2.5}
          className={disabled ? "text-muted-foreground/25" : "text-background"}
        />
      )}
    </Pressable>
  );
}
