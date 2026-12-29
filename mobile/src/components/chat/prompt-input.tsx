"use no memo";
import { Icon } from "@/components/icon";
import { SymbolImage } from "@/components/symbol-image";
import { TouchableGlass } from "@/components/touchable-glass";
import { useI18n } from "@/i18n";
import { AlertCircle, X } from "lucide-react-native";
import { useEffect, useRef, type ComponentRef, type ReactNode } from "react";
import { ActivityIndicator, Pressable, Text, TextInput, View } from "react-native";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";

import { cn } from "@/utils/tailwind";
import { BlurView } from "expo-blur";
import { OfflineReason } from "@/components/offline-reason";
import { useNetworkAction } from "@/view-models/use-network-action";
import { useChatContext } from "./chat-context";
import { useConversationContext } from "./conversation";
import { SpaceFilterBar } from "./space-filter";

/**
 * Root container for the message composer. Positions itself at the bottom of
 * the `<Conversation />` using the shared conversation context. Children are
 * laid out in a horizontal row inside a glass container.
 */
export function PromptInput({
  children,
  onOpenSpacePicker,
}: {
  children: ReactNode;
  onOpenSpacePicker?: () => void;
}) {
  const { promptInputStyle, onPromptInputLayout } = useConversationContext();
  const { error, onDismissError } = useChatContext();
  const sendGate = useNetworkAction("send");

  return (
    <Animated.View
      onLayout={onPromptInputLayout}
      style={[{ position: "absolute", left: 0, right: 0 }, promptInputStyle]}
    >
      {error && (
        <PromptInputError message={error.message} onDismiss={onDismissError} />
      )}
      <OfflineReason reason={sendGate.reason ?? sendGate.note} />
      {onOpenSpacePicker && (
        <SpaceFilterBar onOpenPicker={onOpenSpacePicker} />
      )}
      <Animated.View
        style={{
          flex: 1,
          flexDirection: "row",
          padding: 12,
          gap: 10,
          alignItems: "flex-end",
        }}
      >
        {children}
      </Animated.View>
    </Animated.View>
  );
}

function PromptInputError({
  message,
  onDismiss,
}: {
  message?: string;
  onDismiss?: () => void;
}) {
  const { translations } = useI18n();
  return (
    <Animated.View entering={FadeIn.duration(200)} className="px-3 pb-2">
      <View
        className="flex-row items-center gap-2 rounded-xl bg-card border border-border px-3 py-2.5 border-continuous"
      >
        <Icon icon={AlertCircle} className="w-4 h-4 text-muted-foreground" />
        <Text
          className="flex-1 text-xs text-foreground"
          numberOfLines={2}
        >
          {message || translations.chat.errorGeneration}
        </Text>
        {onDismiss && (
          <Pressable
            onPress={onDismiss}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={translations.chat.dismiss}
            className="p-1 rounded-full active:opacity-60"
          >
            <Icon icon={X} className="w-3.5 h-3.5 text-muted-foreground" />
          </Pressable>
        )}
      </View>
    </Animated.View>
  );
}

/**
 * A circular glass button for actions (e.g. attachments, camera).
 */
export function PromptInputAction(props: {
  children: ReactNode;
  onPress?: () => void;
}) {
  return (
    <TouchableGlass
      hitSlop={4}
      {...props}
      style={{
        width: 44,
        height: 44,
        borderRadius: 22,
        justifyContent: "center",
        alignItems: "center",
      }}
    />
  );
}

/**
 * Glass-wrapped container for the textarea and submit button.
 */
export function PromptInputBody({ children }: { children: ReactNode }) {
  return (
    <BlurView
      tint="systemChromeMaterial"
      className="border-continuous"
      style={{
        flex: 1,
        flexDirection: "row",

        overflow: "hidden",
        borderRadius: 22,
      }}
    >
      {children}
    </BlurView>
  );
}

/**
 * Auto-growing text input for composing messages. Reads/writes the current
 * input value from `ChatContext`.
 */
export function PromptInputTextarea({
  placeholder = "Chat with Agent...",
  maxLength = 4000,
}: {
  placeholder?: string;
  maxLength?: number;
}) {
  const { input, setInput, canSend } = useChatContext();
  const inputRef = useRef<ComponentRef<typeof TextInput>>(null);

  useEffect(() => {
    if (input === "") {
      inputRef.current?.clear();
    }
  }, [input]);

  return (
    <TextInput
      ref={inputRef}
      nativeID="composer"
      editable={canSend !== false}
      cursorColorClassName="text-foreground"
      selectionColorClassName="text-foreground"
      style={{ fontSize: 16 }}
      className="flex-1 pl-4 pr-2 py-3 text-foreground max-h-25"
      value={input}
      onChangeText={setInput}
      placeholder={placeholder}
      multiline
      maxLength={maxLength}
    />
  );
}

/**
 * Submit button that sends the current input. Shows a spinner while the model
 * is generating. Reads state from `ChatContext`.
 */
export function PromptInputSubmit() {
  const { input, isGenerating, canSend, onSend, onStop } = useChatContext();
  const { translations } = useI18n();
  const sendGate = useNetworkAction("send");
  const disabled = !input.trim() || isGenerating || canSend === false || sendGate.blocked;

  if (isGenerating && onStop) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={translations.chat.stopLabel}
        style={({ pressed }) => ({
          width: 34,
          height: 34,
          borderRadius: 17,
          borderCurve: "continuous",
          justifyContent: "center",
          alignItems: "center",
          opacity: pressed ? 0.7 : 1,
          margin: 5,
        })}
        className="bg-foreground"
        onPress={onStop}
      >
        <View className="h-3 w-3 rounded-[3px] bg-background" />
      </Pressable>
    );
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={translations.chat.sendLabel}
      style={({ pressed }) => ({
        width: 34,
        height: 34,
        borderRadius: 17,
        borderCurve: "continuous",
        justifyContent: "center",
        alignItems: "center",
        opacity: pressed ? 0.7 : 1,
        margin: 5,
      })}
      className={disabled ? "bg-secondary" : "bg-foreground"}
      onPress={onSend}
      disabled={disabled}
    >
      {isGenerating ? (
        <Animated.View entering={FadeIn} exiting={FadeOut}>
          <ActivityIndicator size="small" colorClassName="text-foreground" className="text-foreground" />
        </Animated.View>
      ) : (
          <SymbolImage
            name="arrow.up"
            size={16}
            sfEffect="scale/up"
            className={cn(
              "font-semibold",
              disabled
                ? "text-muted-foreground"
                : "text-background",
            )}
          />
      )}
    </Pressable>
  );
}
