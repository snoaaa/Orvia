import { useAppSession } from "@/view-models";
import { ChatView } from "@/views";
import { Redirect, useLocalSearchParams } from "expo-router";

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** App home (#132 gated): unauthenticated sessions are sent to the sign-in screen. */
export default function ChatRoute() {
  const { isAuthenticated } = useAppSession();
  const params = useLocalSearchParams<{
    spaceId?: string | string[];
    conversationId?: string | string[];
  }>();
  if (!isAuthenticated) {
    return <Redirect href="/login" />;
  }
  return (
    <ChatView
      spaceId={firstParam(params.spaceId)}
      conversationId={firstParam(params.conversationId)}
    />
  );
}
