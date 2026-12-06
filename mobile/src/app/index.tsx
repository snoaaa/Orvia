import { ChatView } from "@/views";
import { useLocalSearchParams } from "expo-router";

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default function ChatRoute() {
  const params = useLocalSearchParams<{
    spaceId?: string | string[];
    conversationId?: string | string[];
  }>();
  return (
    <ChatView
      spaceId={firstParam(params.spaceId)}
      conversationId={firstParam(params.conversationId)}
    />
  );
}
