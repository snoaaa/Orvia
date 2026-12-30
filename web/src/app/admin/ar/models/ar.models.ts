/** AR assistance models (spec §8, backend /ar endpoints). */

export type ArFicheStatus = 'draft' | 'published';
export type ArInterventionStatus = 'in_progress' | 'completed' | 'aborted';

export interface ArMarker {
  x?: number | null;
  y?: number | null;
  z?: number | null;
  rotation?: number | null;
  scale?: number | null;
  label?: string | null;
}

export interface ArStep {
  id?: string;
  position?: number;
  title: string;
  instruction: string;
  warning: string | null;
  marker: ArMarker | null;
  evidenceQuery: string | null;
  evidenceDocumentId: string | null;
  evidenceVersionId: string | null;
  evidencePageOrImageId: string | null;
}

export interface ArFicheSummary {
  id: string;
  spaceId: string;
  spaceName: string;
  schoolId: string;
  schoolName: string;
  title: string;
  description: string;
  status: ArFicheStatus | string;
  markerCode: string;
  markerUri: string;
  referenceImageUrl: string | null;
  stepCount: number;
  updatedAt: string;
}

export interface ArFiche extends ArFicheSummary {
  createdById: string | null;
  createdAt: string;
  steps: ArStep[];
}

export interface ArConfirmedStep {
  stepId: string;
  title: string;
  position: number;
  confirmedAt: string;
}

export interface ArPhotoAnnotation {
  x: number;
  y: number;
  label: string;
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
  userEmail: string | null;
  userFullName: string | null;
  deviceId: string | null;
  status: ArInterventionStatus | string;
  confirmedSteps: ArConfirmedStep[];
  note: string | null;
  photoUrl: string | null;
  photoAnnotations: ArPhotoAnnotation[];
  startedAt: string;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Paginated<T> {
  data: T[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface ArStepPayload {
  title: string;
  instruction?: string;
  warning?: string;
  marker?: Record<string, unknown>;
  evidenceQuery?: string;
  evidenceDocumentId?: string;
  evidenceVersionId?: string;
  evidencePageOrImageId?: string;
}

export interface ArFichePayload {
  spaceId?: string;
  title?: string;
  description?: string;
  status?: ArFicheStatus;
  steps?: ArStepPayload[];
}

export interface ArFichesQuery {
  spaceId?: string;
  schoolId?: string;
  status?: ArFicheStatus;
  q?: string;
  page?: number;
  limit?: number;
}

export interface ArInterventionsQuery {
  ficheId?: string;
  userId?: string;
  schoolId?: string;
  status?: ArInterventionStatus;
  from?: string;
  to?: string;
  page?: number;
  limit?: number;
}
