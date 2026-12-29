import { Icon } from "@/components/icon";
import { useI18n } from "@/i18n";
import { REPORT_REASONS, type ReportReason } from "@/models/chat";
import { REPORT_FEEDBACK_MAX_LENGTH } from "@/utils/chat-helpers";
import { OfflineReason } from "@/components/offline-reason";
import { cn } from "@/utils/tailwind";
import { useNetworkAction } from "@/view-models/use-network-action";
import {
  AlertCircle,
  Bookmark,
  BookmarkCheck,
  Check,
  Copy,
  Flag,
  Share2,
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
import type { AnswerReportSubmitResult } from "./chat-context";
import type { ChatMessage } from "./types";

export function MessageActionsBar({
  message,
  copied,
  isSaving,
  isSharing,
  canSave,
  canReport,
  onCopy,
  onToggleSave,
  onShare,
  onOpenReport,
}: {
  message: ChatMessage;
  copied?: boolean;
  isSaving?: boolean;
  isSharing?: boolean;
  canSave?: boolean;
  canReport?: boolean;
  onCopy?: () => void;
  onToggleSave?: () => void;
  onShare?: () => void;
  onOpenReport?: () => void;
}) {
  const { translations } = useI18n();
  const saved = Boolean(message.savedAnswerId);
  const reported = Boolean(message.reported);
  // Copy works offline; saving, sharing and reporting need the API (#290).
  const networkGate = useNetworkAction("save");

  return (
    <>
    <View className="mt-2 flex-row items-center flex-wrap gap-1">
      {onCopy && (
        <Pressable
          onPress={onCopy}
          accessibilityRole="button"
          accessibilityLabel={
            copied ? translations.chat.copiedAction : translations.chat.copyAction
          }
          className={cn(
            "min-h-[32px] flex-row items-center gap-1.5 rounded-lg px-2.5 py-1.5 border transition-colors",
            copied
              ? "bg-muted border-border"
              : "bg-transparent border-transparent active:bg-muted/70",
          )}
        >
          <Icon
            icon={copied ? Check : Copy}
            className={cn(
              "w-3.5 h-3.5",
              copied ? "text-foreground" : "text-muted-foreground",
            )}
          />
          <Text
            className={cn(
              "text-[12px] font-medium",
              copied ? "text-foreground" : "text-muted-foreground",
            )}
          >
            {copied
              ? translations.chat.copiedAction
              : translations.chat.copyAction}
          </Text>
        </Pressable>
      )}

      {onToggleSave && canSave !== false && (
        <Pressable
          onPress={onToggleSave}
          disabled={isSaving || networkGate.blocked}
          accessibilityRole="button"
          accessibilityLabel={
            saved ? translations.chat.savedAction : translations.chat.saveAction
          }
          className={cn(
            "min-h-[32px] flex-row items-center gap-1.5 rounded-lg px-2.5 py-1.5 border transition-colors",
            saved
              ? "bg-muted border-border"
              : "bg-transparent border-transparent active:bg-muted/70",
            (isSaving || networkGate.blocked) && "opacity-60",
          )}
        >
          {isSaving ? (
            <ActivityIndicator size="small" />
          ) : (
            <Icon
              icon={saved ? BookmarkCheck : Bookmark}
              className={cn(
                "w-3.5 h-3.5",
                saved ? "text-foreground" : "text-muted-foreground",
              )}
            />
          )}
          <Text
            className={cn(
              "text-[12px] font-medium",
              saved ? "text-foreground" : "text-muted-foreground",
            )}
          >
            {saved ? translations.chat.savedAction : translations.chat.saveAction}
          </Text>
        </Pressable>
      )}

      {onShare && (
        <Pressable
          onPress={onShare}
          disabled={isSharing || networkGate.blocked}
          accessibilityRole="button"
          accessibilityLabel={translations.chat.shareAction}
          className={cn(
            "min-h-[32px] flex-row items-center gap-1.5 rounded-lg px-2.5 py-1.5 border border-transparent active:bg-muted/70",
            (isSharing || networkGate.blocked) && "opacity-60",
          )}
        >
          {isSharing ? (
            <ActivityIndicator size="small" />
          ) : (
            <Icon icon={Share2} className="w-3.5 h-3.5 text-muted-foreground" />
          )}
          <Text className="text-[12px] font-medium text-muted-foreground">
            {translations.chat.shareAction}
          </Text>
        </Pressable>
      )}

      {onOpenReport && canReport !== false && (
        <Pressable
          onPress={reported ? undefined : onOpenReport}
          disabled={reported || networkGate.blocked}
          accessibilityRole="button"
          accessibilityLabel={
            reported
              ? translations.chat.reportedAction
              : translations.chat.reportAction
          }
          className={cn(
            "min-h-[32px] flex-row items-center gap-1.5 rounded-lg px-2.5 py-1.5 border transition-colors",
            reported
              ? "bg-muted/80 border-border/80 opacity-85"
              : "bg-transparent border-transparent active:bg-muted/70",
          )}
        >
          <Icon
            icon={reported ? Check : Flag}
            className={cn(
              "w-3.5 h-3.5",
              reported ? "text-foreground" : "text-muted-foreground",
            )}
          />
          <Text
            className={cn(
              "text-[12px] font-medium",
              reported ? "text-foreground" : "text-muted-foreground",
            )}
          >
            {reported
              ? translations.chat.reportedAction
              : translations.chat.reportAction}
          </Text>
        </Pressable>
      )}
    </View>
    {networkGate.blocked && (onToggleSave || onShare || onOpenReport) ? (
      <OfflineReason reason={networkGate.reason} className="px-0" />
    ) : null}
    </>
  );
}

export function ReportAnswerModal({
  visible,
  messageId,
  onClose,
  onSubmit,
}: {
  visible: boolean;
  messageId: string | null;
  onClose: () => void;
  onSubmit: (
    messageId: string,
    reason: ReportReason,
    feedback?: string,
  ) => Promise<AnswerReportSubmitResult>;
}) {
  const { translations } = useI18n();
  const insets = useSafeAreaInsets();
  const isWeb = Platform.OS === "web";
  const [spinnerColor] = useCSSVariable(["--app-background"]) as string[];

  const [submitting, setSubmitting] = useState(false);
  const [draft, setDraft] = useState<{
    forMessageId: string | null;
    reason: ReportReason | null;
    feedback: string;
    submitError: string | null;
  }>({
    forMessageId: messageId,
    reason: null,
    feedback: "",
    submitError: null,
  });

  const activeDraft =
    draft.forMessageId === messageId
      ? draft
      : {
          forMessageId: messageId,
          reason: null,
          feedback: "",
          submitError: null,
        };
  const selectedReason = activeDraft.reason;
  const feedback = activeDraft.feedback;
  const submitError = activeDraft.submitError;

  const resetForm = () => {
    setDraft({
      forMessageId: messageId,
      reason: null,
      feedback: "",
      submitError: null,
    });
    setSubmitting(false);
  };

  const handleClose = () => {
    if (submitting) return;
    resetForm();
    onClose();
  };

  const handleConfirm = async () => {
    if (!messageId || submitting) return;
    if (!selectedReason) {
      setDraft({
        ...activeDraft,
        submitError: translations.chat.reportSelectReasonError,
      });
      return;
    }

    setSubmitting(true);
    setDraft({ ...activeDraft, submitError: null });
    const res = await onSubmit(messageId, selectedReason, feedback);
    setSubmitting(false);

    if (res.ok) {
      resetForm();
      onClose();
    } else {
      setDraft((prev) => ({
        ...(prev.forMessageId === messageId ? prev : activeDraft),
        submitError: res.error || translations.chat.errorGeneration,
      }));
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
                ? "w-full max-w-[480px] max-h-[84vh] rounded-2xl"
                : "w-full max-h-[86%] rounded-t-3xl",
            )}
          >
            {!isWeb && (
              <View className="items-center pt-2.5 pb-1">
                <View className="w-9 h-1 rounded-full bg-border" />
              </View>
            )}

            {/* Header */}
            <View className="flex-row items-center justify-between px-5 py-3.5 border-b border-border/60">
              <View className="flex-row items-center gap-2 flex-1 min-w-0">
                <View className="w-7 h-7 rounded-lg bg-muted border border-border/70 items-center justify-center">
                  <Icon icon={Flag} className="w-3.5 h-3.5 text-foreground" />
                </View>
                <Text
                  numberOfLines={1}
                  className="text-[17px] font-semibold text-foreground"
                >
                  {translations.chat.reportModalTitle}
                </Text>
              </View>
              <Pressable
                onPress={handleClose}
                disabled={submitting}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={translations.chat.dismiss}
                className="w-9 h-9 rounded-xl items-center justify-center active:bg-muted"
              >
                <Icon icon={X} className="w-4.5 h-4.5 text-foreground" />
              </Pressable>
            </View>

            {/* Body */}
            <ScrollView
              key={messageId ?? "report-empty"}
              keyboardShouldPersistTaps="handled"
              contentContainerClassName="px-5 py-4 gap-4"
              showsVerticalScrollIndicator={false}
            >
              <Text className="text-[13px] text-muted-foreground leading-relaxed">
                {translations.chat.reportModalSubtitle}
              </Text>

              {/* Reason selector */}
              <View className="gap-2">
                <Text className="text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">
                  {translations.chat.reportReasonLabel}
                </Text>
                {REPORT_REASONS.map((reasonKey) => {
                  const active = selectedReason === reasonKey;
                  const meta = translations.chat.reportReasons[reasonKey];
                  return (
                    <Pressable
                      key={reasonKey}
                      onPress={() => {
                        setDraft({
                          ...activeDraft,
                          reason: reasonKey,
                          submitError: null,
                        });
                      }}
                      accessibilityRole="radio"
                      accessibilityState={{ selected: active }}
                      className={cn(
                        "rounded-xl border px-3.5 py-2.5 flex-row items-start gap-3 transition-colors",
                        active
                          ? "bg-muted border-foreground"
                          : "bg-card border-border/70 active:bg-muted/50",
                      )}
                    >
                      <View
                        className={cn(
                          "mt-0.5 w-4 h-4 rounded-full border items-center justify-center shrink-0",
                          active
                            ? "border-foreground bg-foreground"
                            : "border-muted-foreground",
                        )}
                      >
                        {active && (
                          <View className="w-1.5 h-1.5 rounded-full bg-background" />
                        )}
                      </View>
                      <View className="flex-1 min-w-0 gap-0.5">
                        <Text className="text-[14px] font-medium text-foreground">
                          {meta.label}
                        </Text>
                        <Text className="text-[12px] text-muted-foreground leading-snug">
                          {meta.description}
                        </Text>
                      </View>
                    </Pressable>
                  );
                })}
              </View>

              {/* Optional explanation */}
              <View className="gap-1.5">
                <View className="flex-row items-center justify-between">
                  <Text className="text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">
                    {translations.chat.reportFeedbackLabel}
                  </Text>
                  {feedback.length > 0 && (
                    <Text className="text-[11px] text-muted-foreground">
                      {feedback.length}/{REPORT_FEEDBACK_MAX_LENGTH}
                    </Text>
                  )}
                </View>
                <TextInput
                  value={feedback}
                  onChangeText={(nextFeedback) =>
                    setDraft({
                      ...activeDraft,
                      feedback: nextFeedback,
                      submitError: null,
                    })
                  }
                  placeholder={translations.chat.reportFeedbackPlaceholder}
                  placeholderTextColor="#8E8E93"
                  multiline
                  maxLength={REPORT_FEEDBACK_MAX_LENGTH}
                  editable={!submitting}
                  textAlignVertical="top"
                  className="min-h-[84px] max-h-[140px] rounded-xl border border-border bg-muted/40 px-3.5 py-2.5 text-[14px] text-foreground"
                />
              </View>

              {/* Inline error notice inside modal */}
              {submitError && (
                <View className="rounded-xl bg-muted border border-border px-3 py-2.5 flex-row items-start gap-2">
                  <View className="mt-0.5">
                    <Icon
                      icon={AlertCircle}
                      className="w-4 h-4 text-foreground"
                    />
                  </View>
                  <Text className="flex-1 text-[13px] text-foreground">
                    {submitError}
                  </Text>
                </View>
              )}
            </ScrollView>

            {/* Footer actions */}
            <View
              className={cn(
                "px-5 pt-3 border-t border-border/60 flex-row items-center gap-2.5",
                isWeb ? "pb-5" : "pb-2",
              )}
            >
              <Pressable
                onPress={handleClose}
                disabled={submitting}
                accessibilityRole="button"
                accessibilityLabel={translations.chat.reportCancel}
                className="min-h-[44px] flex-1 items-center justify-center rounded-xl border border-border bg-card px-4 py-2.5 active:bg-muted"
              >
                <Text className="text-[14px] font-medium text-foreground">
                  {translations.chat.reportCancel}
                </Text>
              </Pressable>

              <Pressable
                onPress={() => void handleConfirm()}
                disabled={submitting || !selectedReason}
                accessibilityRole="button"
                accessibilityLabel={translations.chat.reportSubmit}
                className={cn(
                  "min-h-[44px] flex-1 flex-row items-center justify-center gap-2 rounded-xl bg-foreground px-4 py-2.5 active:opacity-80",
                  (submitting || !selectedReason) && "opacity-45",
                )}
              >
                {submitting && (
                  <ActivityIndicator size="small" color={spinnerColor} />
                )}
                <Text className="text-[14px] font-semibold text-background">
                  {submitting
                    ? translations.chat.reportSubmitting
                    : translations.chat.reportSubmit}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
