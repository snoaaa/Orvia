import type {
  ArFiche,
  ArFicheSummary,
  ArPhotoAnnotation,
  ArStep,
} from "@/utils/ar-helpers";
import { apiClient, apiUpload } from "./api";
import { getOrCreateDeviceId } from "./device-id";

export interface ArEvidencePassage {
  documentId: string;
  documentTitle: string;
  versionId: string;
  versionNumber: number | null;
  mimeType: string;
  pageNumber: number;
  pageOrImageId: string;
  sectionTitle: string | null;
  excerpt: string;
  zone: unknown;
}

export interface ArEvidence {
  query: string;
  found: boolean;
  passages: ArEvidencePassage[];
}

export interface ArRecognitionResult {
  matched: boolean;
  reason: string | null;
  ficheId: string | null;
  ficheTitle: string | null;
  spaceId: string | null;
}

export interface ArConfirmedStep {
  stepId: string;
  title: string;
  position: number;
  confirmedAt: string;
}

export interface ArIntervention {
  id: string;
  ficheId: string;
  ficheTitle: string;
  spaceId: string;
  spaceName: string;
  schoolId: string;
  schoolName: string;
  userId: string;
  deviceId: string | null;
  status: string;
  confirmedSteps: ArConfirmedStep[];
  note: string | null;
  photoUrl: string | null;
  photoAnnotations: ArPhotoAnnotation[];
  startedAt: string;
  completedAt: string | null;
}

export interface ArInterventionPage {
  data: ArIntervention[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface ArLocalPhoto {
  uri: string;
  fileName?: string;
  mimeType?: string;
}

function appendPhoto(form: FormData, photo: ArLocalPhoto, name = "file"): void {
  form.append(name, {
    uri: photo.uri,
    name: photo.fileName ?? "photo.jpg",
    type: photo.mimeType ?? "image/jpeg",
  } as unknown as Blob);
}

/**
 * Mobile AR assistance API client (spec §8.1, `ar:use`): published fiches, QR markers, markerless recognition,
 * RAG evidence ("Voir la preuve") and the field intervention history with annotated photos.
 */
export const arService = {
  listFiches(spaceId?: string): Promise<ArFiche[]> {
    const query = spaceId ? `?spaceId=${encodeURIComponent(spaceId)}` : "";
    return apiClient.get<ArFiche[]>(`/ar/assist/fiches${query}`);
  },

  getFiche(id: string): Promise<ArFiche> {
    return apiClient.get<ArFiche>(`/ar/assist/fiches/${encodeURIComponent(id)}`);
  },

  getFicheByMarker(code: string): Promise<ArFiche> {
    return apiClient.get<ArFiche>(`/ar/assist/fiches/by-marker/${encodeURIComponent(code)}`);
  },

  stepEvidence(ficheId: string, stepId: string): Promise<ArEvidence> {
    return apiClient.post<ArEvidence>(
      `/ar/assist/fiches/${encodeURIComponent(ficheId)}/steps/${encodeURIComponent(stepId)}/evidence`,
      {},
    );
  },

  search(ficheId: string, q: string): Promise<ArEvidence> {
    return apiClient.post<ArEvidence>(`/ar/assist/fiches/${encodeURIComponent(ficheId)}/search`, { q });
  },

  recognize(photo: ArLocalPhoto, spaceId?: string): Promise<ArRecognitionResult> {
    const form = new FormData();
    appendPhoto(form, photo, "file");
    const query = spaceId ? `?spaceId=${encodeURIComponent(spaceId)}` : "";
    return apiUpload<ArRecognitionResult>(`/ar/assist/recognize${query}`, form);
  },

  async createIntervention(ficheId: string): Promise<ArIntervention> {
    const deviceId = await getOrCreateDeviceId().catch(() => undefined);
    return apiClient.post<ArIntervention>("/ar/assist/interventions", {
      ficheId,
      ...(deviceId ? { deviceId } : {}),
    });
  },

  updateIntervention(
    id: string,
    patch: { confirmedStepIds?: string[]; note?: string; status?: "in_progress" | "completed" | "aborted" },
  ): Promise<ArIntervention> {
    return apiClient.patch<ArIntervention>(`/ar/assist/interventions/${encodeURIComponent(id)}`, patch);
  },

  uploadPhoto(id: string, photo: ArLocalPhoto, annotations: ArPhotoAnnotation[]): Promise<ArIntervention> {
    const form = new FormData();
    appendPhoto(form, photo, "file");
    form.append("annotations", JSON.stringify(annotations));
    return apiUpload<ArIntervention>(`/ar/assist/interventions/${encodeURIComponent(id)}/photo`, form);
  },

  listMyInterventions(page = 1): Promise<ArInterventionPage> {
    return apiClient.get<ArInterventionPage>(`/ar/assist/interventions?page=${page}&limit=20`);
  },
};

export type { ArFiche, ArFicheSummary, ArStep };
