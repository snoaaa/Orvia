import {
  ChatProvider,
  type ChatContextValue,
  Conversation,
  ConversationEmptyState,
  ConversationScrollButton,
  GenerationStatusIndicator,
  Message,
  MessageErrorCard,
  MessageResponse,
  NotEnoughEvidenceCard,
  PromptInput,
  PromptInputAction,
  PromptInputBody,
  PromptInputSubmit,
  PromptInputTextarea,
  SpacePickerModal,
  StreamingMessage,
  type ChatMessage,
} from "@/components/chat";
import { Icon } from "@/components/icon";
import { MainHeader } from "@/components/main-header";
import { PermissionGate } from "@/components/permission-gate";
import { useI18n } from "@/i18n";
import {
  useChatPermissionsViewModel,
  useMockChatViewModel,
  useOrviaChatViewModel,
} from "@/view-models";
import { Link } from "expo-router";
import { Plus } from "lucide-react-native";
import { useCallback, useState } from "react";

function ChatScreenContent({
  chat,
  canAccessAttachments,
}: {
  chat: ChatContextValue;
  canAccessAttachments: boolean;
}) {
  const {
    isGenerating,
    streamingStore,
    onRetryMessage,
    onSearchAllSpaces,
    canSend,
    spaceFilter,
  } = chat;
  const { translations } = useI18n();
  const [spacePickerOpen, setSpacePickerOpen] = useState(false);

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

      if (!isStreaming && item.notEnoughEvidence) {
        const canBroadenToAllSpaces = Boolean(
          item.spaceName &&
            spaceFilter?.selectedSpaceId &&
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
          </Message>
        );
      }

      return (
        <Message from="assistant">
          {isStreaming ? (
            <StreamingMessage store={streamingStore} />
          ) : (
            <MessageResponse>{item.content}</MessageResponse>
          )}
        </Message>
      );
    },
    [
      isGenerating,
      onRetryMessage,
      onSearchAllSpaces,
      spaceFilter?.selectedSpaceId,
      streamingStore,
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
            <ConversationEmptyState
              title={translations.chat.emptyTitle}
              description={emptySubtitle}
            />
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
      </ChatProvider>
      <MainHeader />
    </>
  );
}

function MockChatContent({
  canAccessAttachments,
  spaceId,
}: {
  canAccessAttachments: boolean;
  spaceId?: string;
}) {
  const chat = useMockChatViewModel({ initialSpaceId: spaceId });
  return (
    <ChatScreenContent
      chat={chat}
      canAccessAttachments={canAccessAttachments}
    />
  );
}

function OrviaChatContent({
  canAccessAttachments,
  spaceId,
}: {
  canAccessAttachments: boolean;
  spaceId?: string;
}) {
  const chat = useOrviaChatViewModel({ initialSpaceId: spaceId });
  return (
    <ChatScreenContent
      chat={chat}
      canAccessAttachments={canAccessAttachments}
    />
  );
}

export function ChatView({ spaceId }: { spaceId?: string } = {}) {
  const { isMockMode, canAccessAttachments } = useChatPermissionsViewModel();
  return isMockMode ? (
    <MockChatContent
      canAccessAttachments={canAccessAttachments}
      spaceId={spaceId}
    />
  ) : (
    <OrviaChatContent
      canAccessAttachments={canAccessAttachments}
      spaceId={spaceId}
    />
  );
}
