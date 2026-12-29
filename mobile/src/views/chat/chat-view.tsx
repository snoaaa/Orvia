import {
  AnswerOfflineBadge,
  ChatProvider,
  type ChatContextValue,
  CitationReferenceModal,
  Conversation,
  ConversationEmptyState,
  ConversationScrollButton,
  GenerationStatusIndicator,
  Message,
  MessageActionsBar,
  MessageCitationsBar,
  MessageErrorCard,
  MessageResponse,
  NotEnoughEvidenceCard,
  PromptInput,
  PromptInputAction,
  PromptInputBody,
  PromptInputSubmit,
  PromptInputTextarea,
  QueuedQuestionBar,
  ReportAnswerModal,
  SpacePickerModal,
  StoppedAnswer,
  StreamingMessage,
  type ChatMessage,
} from "@/components/chat";
import { Icon } from "@/components/icon";
import { MainHeader } from "@/components/main-header";
import { PermissionGate } from "@/components/permission-gate";
import { useI18n } from "@/i18n";
import type { MessageCitation } from "@/models/chat";
import { buildDocumentViewerRouteParams, citationNotice } from "@/utils/chat-helpers";
import {
  useChatPermissionsViewModel,
  useNetwork,
  useOrviaChatViewModel,
} from "@/view-models";
import { useNetworkAction } from "@/view-models/use-network-action";
import { Link, useFocusEffect, useRouter } from "expo-router";
import { Plus } from "lucide-react-native";
import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, AppState, Text, View } from "react-native";

/** How often an open source sheet checks whether a re-indexing source is back. */
const REINDEXING_CHECK_MS = 8000;

function ChatScreenContent({
  chat,
  canAccessAttachments,
}: {
  chat: ChatContextValue;
  canAccessAttachments: boolean;
}) {
  const {
    isGenerating,
    isLoadingHistory,
    streamingStore,
    onRetryMessage,
    onShowFullAnswer,
    onSearchAllSpaces,
    onCopyMessage,
    onToggleSaveMessage,
    onShareMessage,
    onReportMessage,
    onRefreshSources,
    onCancelQueued,
    onRetryQueued,
    canSend,
    canSave,
    canReport,
    copiedMessageId,
    savingMessageIds,
    sharingMessageIds,
    spaceFilter,
  } = chat;
  const { translations } = useI18n();
  const router = useRouter();
  const { isOffline } = useNetwork();
  const sendGate = useNetworkAction("send");
  const [spacePickerOpen, setSpacePickerOpen] = useState(false);
  const [reportTargetId, setReportTargetId] = useState<string | null>(null);
  const [citationSheet, setCitationSheet] = useState<{
    messageId: string;
    activeId: string;
  } | null>(null);
  const selectedSpaceId = spaceFilter?.selectedSpaceId ?? null;
  const spacesCount = spaceFilter?.spaces.length ?? 0;

  const openCitationSheet = useCallback(
    (messageId: string, citation: MessageCitation) => {
      setCitationSheet({ messageId, activeId: citation.id });
      void onRefreshSources?.();
    },
    [onRefreshSources],
  );

  // Read from the messages, not kept apart, so the notice goes away once access is back (#279).
  const sheetCitations =
    chat.messages.find((m) => m.id === citationSheet?.messageId)?.citations ?? [];
  const waitsForReindexing = sheetCitations.some((c) => citationNotice(c) === "reindexing");

  useEffect(() => {
    if (!waitsForReindexing || !onRefreshSources) return;
    const timer = setInterval(() => void onRefreshSources(), REINDEXING_CHECK_MS);
    return () => clearInterval(timer);
  }, [waitsForReindexing, onRefreshSources]);

  // Sources may have changed while the reader was on another screen or in another app.
  useFocusEffect(
    useCallback(() => {
      void onRefreshSources?.();
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") void onRefreshSources?.();
      });
      return () => subscription.remove();
    }, [onRefreshSources]),
  );

  const handleOpenDocument = useCallback(
    (citation: MessageCitation) => {
      const target = buildDocumentViewerRouteParams(citation);
      if (!target) return;
      setCitationSheet(null);
      router.push(target);
    },
    [router],
  );

  const renderMessage = useCallback(
    ({ item }: { item: ChatMessage }) => {
      if (item.role === "user") {
        if (item.queue) {
          return (
            <View>
              <Message from="user">{item.content}</Message>
              <QueuedQuestionBar queue={item.queue} onCancel={onCancelQueued} onRetry={onRetryQueued} />
            </View>
          );
        }
        return <Message from="user">{item.content}</Message>;
      }

      if (item.status === "pending" || item.status === "generating") {
        return (
          <Message from="assistant">
            <GenerationStatusIndicator status={item.status} />
          </Message>
        );
      }

      if (item.status === "stopped") {
        return (
          <Message from="assistant">
            <StoppedAnswer
              content={item.content}
              onShowFullAnswer={
                item.streamMessageId && onShowFullAnswer
                  ? () => onShowFullAnswer(item.id)
                  : undefined
              }
              disabled={isGenerating || isOffline}
            />
          </Message>
        );
      }

      if (item.status === "failed") {
        return (
          <Message from="assistant">
            <MessageErrorCard
              message={item.errorMessage}
              onRetry={onRetryMessage ? () => onRetryMessage(item.id) : undefined}
              retryDisabled={isGenerating || sendGate.blocked}
            />
          </Message>
        );
      }

      const isStreaming =
        item.status === "streaming" || (isGenerating && item.content === "");

      const showActions = item.status === undefined || item.status === "done";
      const renderActionsBar = () =>
        showActions ? (
          <>
            <AnswerOfflineBadge
              citations={item.notEnoughEvidence ? [] : (item.citations ?? [])}
            />
            <MessageActionsBar
              message={item}
              copied={copiedMessageId === item.id}
              isSaving={savingMessageIds?.includes(item.id)}
              isSharing={sharingMessageIds?.includes(item.id)}
              canSave={canSave}
              canReport={canReport}
              onCopy={onCopyMessage ? () => onCopyMessage(item.id) : undefined}
              onToggleSave={
                onToggleSaveMessage ? () => onToggleSaveMessage(item.id) : undefined
              }
              onShare={onShareMessage ? () => onShareMessage(item.id) : undefined}
              onOpenReport={
                onReportMessage ? () => setReportTargetId(item.id) : undefined
              }
            />
          </>
        ) : null;

      if (!isStreaming && item.notEnoughEvidence) {
        const canBroadenToAllSpaces = Boolean(
          item.spaceName &&
            selectedSpaceId &&
            spacesCount > 1 &&
            item.retryQuestion &&
            onSearchAllSpaces,
        );
        return (
          <Message from="assistant">
            <NotEnoughEvidenceCard
              content={item.content}
              spaceName={item.spaceName}
              disabled={isGenerating || sendGate.blocked}
              onSearchAllSpaces={
                canBroadenToAllSpaces && item.retryQuestion && onSearchAllSpaces
                  ? () => onSearchAllSpaces(item.retryQuestion!)
                  : undefined
              }
            />
            {renderActionsBar()}
          </Message>
        );
      }

      const citations = item.notEnoughEvidence ? [] : (item.citations ?? []);

      return (
        <Message from="assistant">
          {isStreaming ? (
            <StreamingMessage store={streamingStore} />
          ) : (
            <>
              <MessageResponse
                citations={citations}
                notEnoughEvidence={item.notEnoughEvidence}
                onPressCitation={
                  citations.length > 0
                    ? (citation) => openCitationSheet(item.id, citation)
                    : undefined
                }
              >
                {item.content}
              </MessageResponse>
              {citations.length > 0 && (
                <MessageCitationsBar
                  citations={citations}
                  onSelectCitation={(citation) =>
                    openCitationSheet(item.id, citation)
                  }
                />
              )}
              {renderActionsBar()}
            </>
          )}
        </Message>
      );
    },
    [
      isGenerating,
      isOffline,
      sendGate.blocked,
      onRetryMessage,
      onShowFullAnswer,
      onSearchAllSpaces,
      openCitationSheet,
      selectedSpaceId,
      spacesCount,
      streamingStore,
      copiedMessageId,
      savingMessageIds,
      sharingMessageIds,
      canSave,
      canReport,
      onCopyMessage,
      onToggleSaveMessage,
      onShareMessage,
      onReportMessage,
      onCancelQueued,
      onRetryQueued,
    ],
  );

  const emptySubtitle =
    canSend === false
      ? translations.chat.permissionBlocked
      : spaceFilter?.selectedSpace
        ? spaceFilter.selectedSpace.name
        : translations.chat.emptySubtitle;

  return (
    <>
      <ChatProvider value={chat}>
        <Conversation
          renderMessage={renderMessage}
          emptyState={
            isLoadingHistory ? (
              <View className="flex-1 justify-center items-center gap-3 px-6">
                <ActivityIndicator size="large" />
                <Text className="text-[14px] text-muted-foreground text-center">
                  {translations.chat.loadingHistory}
                </Text>
              </View>
            ) : (
              <ConversationEmptyState
                title={translations.chat.emptyTitle}
                description={emptySubtitle}
              />
            )
          }
        >
          <ConversationScrollButton />
          <PromptInput
            onOpenSpacePicker={
              spaceFilter ? () => setSpacePickerOpen(true) : undefined
            }
          >
            <PermissionGate when={canAccessAttachments}>
              <Link href="/attachments" asChild>
                <PromptInputAction>
                  <Icon icon={Plus} className="w-5 h-5 text-muted-foreground" />
                </PromptInputAction>
              </Link>
            </PermissionGate>
            <PromptInputBody>
              <PromptInputTextarea
                placeholder={
                  canSend === false
                    ? translations.chat.permissionBlocked
                    : translations.chat.inputPlaceholder
                }
              />
              <PromptInputSubmit />
            </PromptInputBody>
          </PromptInput>
        </Conversation>
        <SpacePickerModal
          visible={spacePickerOpen}
          onClose={() => setSpacePickerOpen(false)}
        />
        <CitationReferenceModal
          visible={citationSheet !== null && sheetCitations.length > 0}
          citations={sheetCitations}
          activeCitationId={citationSheet?.activeId ?? null}
          onSelectCitation={(citation) =>
            setCitationSheet((prev) =>
              prev ? { ...prev, activeId: citation.id } : null,
            )
          }
          onClose={() => setCitationSheet(null)}
          onOpenDocument={handleOpenDocument}
        />
        {onReportMessage && (
          <ReportAnswerModal
            visible={reportTargetId !== null}
            messageId={reportTargetId}
            onClose={() => setReportTargetId(null)}
            onSubmit={onReportMessage}
          />
        )}
      </ChatProvider>
      <MainHeader />
    </>
  );
}

function OrviaChatContent({
  canAccessAttachments,
  spaceId,
  conversationId,
}: {
  canAccessAttachments: boolean;
  spaceId?: string;
  conversationId?: string;
}) {
  const chat = useOrviaChatViewModel({
    initialSpaceId: spaceId,
    conversationId,
  });
  return (
    <ChatScreenContent
      chat={chat}
      canAccessAttachments={canAccessAttachments}
    />
  );
}

export function ChatView({
  spaceId,
  conversationId,
}: {
  spaceId?: string;
  conversationId?: string;
} = {}) {
  const { canAccessAttachments } = useChatPermissionsViewModel();
  return (
    <OrviaChatContent
      canAccessAttachments={canAccessAttachments}
      spaceId={spaceId}
      conversationId={conversationId}
    />
  );
}
