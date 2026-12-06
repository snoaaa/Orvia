import {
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
  ReportAnswerModal,
  SpacePickerModal,
  StreamingMessage,
  type ChatMessage,
} from "@/components/chat";
import { Icon } from "@/components/icon";
import { MainHeader } from "@/components/main-header";
import { PermissionGate } from "@/components/permission-gate";
import { useI18n } from "@/i18n";
import type { MessageCitation } from "@/models/chat";
import { buildDocumentViewerRouteParams } from "@/utils/chat-helpers";
import {
  useChatPermissionsViewModel,
  useOrviaChatViewModel,
} from "@/view-models";
import { Link, useRouter } from "expo-router";
import { Plus } from "lucide-react-native";
import { useCallback, useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";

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
    onSearchAllSpaces,
    onCopyMessage,
    onToggleSaveMessage,
    onShareMessage,
    onReportMessage,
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
  const [spacePickerOpen, setSpacePickerOpen] = useState(false);
  const [reportTargetId, setReportTargetId] = useState<string | null>(null);
  const [citationSheet, setCitationSheet] = useState<{
    citations: MessageCitation[];
    activeId: string;
  } | null>(null);
  const selectedSpaceId = spaceFilter?.selectedSpaceId ?? null;
  const spacesCount = spaceFilter?.spaces.length ?? 0;

  const openCitationSheet = useCallback(
    (citations: MessageCitation[], citation: MessageCitation) => {
      setCitationSheet({ citations, activeId: citation.id });
    },
    [],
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
        return <Message from="user">{item.content}</Message>;
      }

      if (item.status === "pending" || item.status === "generating") {
        return (
          <Message from="assistant">
            <GenerationStatusIndicator status={item.status} />
          </Message>
        );
      }

      if (item.status === "failed") {
        return (
          <Message from="assistant">
            <MessageErrorCard
              message={item.errorMessage}
              onRetry={onRetryMessage ? () => onRetryMessage(item.id) : undefined}
              retryDisabled={isGenerating}
            />
          </Message>
        );
      }

      const isStreaming =
        item.status === "streaming" || (isGenerating && item.content === "");

      const showActions = item.status === undefined || item.status === "done";
      const renderActionsBar = () =>
        showActions ? (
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
              disabled={isGenerating}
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
                    ? (citation) => openCitationSheet(citations, citation)
                    : undefined
                }
              >
                {item.content}
              </MessageResponse>
              {citations.length > 0 && (
                <MessageCitationsBar
                  citations={citations}
                  onSelectCitation={(citation) =>
                    openCitationSheet(citations, citation)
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
      onRetryMessage,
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
          visible={citationSheet !== null}
          citations={citationSheet?.citations ?? []}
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
