import { DocumentViewerView } from "@/views";
import { useLocalSearchParams } from "expo-router";

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default function DocumentViewerRoute() {
  const params = useLocalSearchParams<{
    id?: string | string[];
    version?: string | string[];
    versionNo?: string | string[];
    available?: string | string[];
    page?: string | string[];
    pageOrImageId?: string | string[];
    zone?: string | string[];
    title?: string | string[];
    excerpt?: string | string[];
    marker?: string | string[];
  }>();

  return (
    <DocumentViewerView
      id={firstParam(params.id) ?? ""}
      version={firstParam(params.version)}
      versionNo={firstParam(params.versionNo)}
      available={firstParam(params.available)}
      page={firstParam(params.page)}
      pageOrImageId={firstParam(params.pageOrImageId)}
      zone={firstParam(params.zone)}
      title={firstParam(params.title)}
      excerpt={firstParam(params.excerpt)}
      marker={firstParam(params.marker)}
    />
  );
}
