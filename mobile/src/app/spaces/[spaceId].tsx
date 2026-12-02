import { useI18n } from "@/i18n";
import { SpaceDocumentsView } from "@/views";
import { Stack, useLocalSearchParams } from "expo-router";

export default function SpaceDocumentsRoute() {
  const { spaceId, name } = useLocalSearchParams<{ spaceId: string; name?: string }>();
  const { translations } = useI18n();

  return (
    <>
      <Stack.Screen options={{ title: name || translations.documents.title }} />
      <SpaceDocumentsView spaceId={spaceId} spaceName={name} />
    </>
  );
}
