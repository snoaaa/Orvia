import { DocumentsView } from "@/views";
import { useLocalSearchParams } from "expo-router";

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default function DocumentsIndexRoute() {
  const params = useLocalSearchParams<{
    spaceId?: string | string[];
    spaceName?: string | string[];
  }>();
  return (
    <DocumentsView
      spaceId={firstParam(params.spaceId)}
      spaceName={firstParam(params.spaceName)}
    />
  );
}
