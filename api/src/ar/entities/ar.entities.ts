import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { CitationZoneEntity } from '../../conversations/entities/message-citation.entity.js';
import { AR_FICHE_STATUSES, AR_INTERVENTION_STATUSES } from '../constants/ar.constants.js';
import type { ArMarkerOverlay, ArPhotoAnnotation } from '../utils/ar.utils.js';

export class ArStepEntity {
  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174030' })
  id: string;

  @ApiProperty({ example: 0, description: 'Order of the step in the fiche (0-based)' })
  position: number;

  @ApiProperty({ example: 'Switch off the power' })
  title: string;

  @ApiProperty({ example: 'Press the red button and wait for the light to go off.' })
  instruction: string;

  @ApiPropertyOptional({ example: 'Wear gloves. High voltage.', nullable: true, type: String })
  warning: string | null;

  @ApiPropertyOptional({
    example: { x: 0.5, y: 0.35, z: 0.2, label: 'Power switch' },
    nullable: true,
    description: 'Overlay marker coordinates / label for the AR view',
    type: Object,
  })
  marker: ArMarkerOverlay | null;

  @ApiPropertyOptional({ example: 'power switch steps', nullable: true, type: String })
  evidenceQuery: string | null;

  @ApiPropertyOptional({ example: '123e4567-e89b-12d3-a456-426614174010', nullable: true, type: String })
  evidenceDocumentId: string | null;

  @ApiPropertyOptional({ example: '123e4567-e89b-12d3-a456-426614174012', nullable: true, type: String })
  evidenceVersionId: string | null;

  @ApiPropertyOptional({ example: 'page-4', nullable: true, type: String })
  evidencePageOrImageId: string | null;

  constructor(partial: Partial<ArStepEntity>) {
    Object.assign(this, partial);
  }
}

export class ArFicheSummaryEntity {
  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174020' })
  id: string;

  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174011' })
  spaceId: string;

  @ApiProperty({ example: 'Maintenance' })
  spaceName: string;

  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174001' })
  schoolId: string;

  @ApiProperty({ example: 'Demo School A' })
  schoolName: string;

  @ApiProperty({ example: 'Lab pump P-12' })
  title: string;

  @ApiProperty({ example: 'Centrifugal pump of the water loop.' })
  description: string;

  @ApiProperty({ enum: AR_FICHE_STATUSES, example: 'published' })
  status: string;

  @ApiProperty({ example: 'ar-3f9a1c2b4d', description: 'Marker code; QR/deep-link payload is markerUri' })
  markerCode: string;

  @ApiProperty({ example: 'orvia://ar/ar-3f9a1c2b4d' })
  markerUri: string;

  @ApiPropertyOptional({ example: '/ar/assist/fiches/123.../reference-image', nullable: true, type: String })
  referenceImageUrl: string | null;

  @ApiProperty({ example: 4, description: 'Number of steps' })
  stepCount: number;

  @ApiProperty({ example: '2026-12-30T12:00:00.000Z' })
  updatedAt: Date;

  constructor(partial: Partial<ArFicheSummaryEntity>) {
    Object.assign(this, partial);
  }
}

export class ArFicheEntity extends ArFicheSummaryEntity {
  @ApiPropertyOptional({ example: '123e4567-e89b-12d3-a456-426614174000', nullable: true, type: String })
  createdById: string | null;

  @ApiProperty({ example: '2026-12-30T12:00:00.000Z' })
  createdAt: Date;

  @ApiProperty({ type: [ArStepEntity] })
  steps: ArStepEntity[];

  constructor(partial: Partial<ArFicheEntity>) {
    super(partial);
    this.steps = partial.steps ?? [];
  }
}

export class PaginatedArFichesEntity {
  @ApiProperty({ type: [ArFicheSummaryEntity] })
  data: ArFicheSummaryEntity[];

  @ApiProperty({ example: 3 })
  total: number;

  @ApiProperty({ example: 1 })
  page: number;

  @ApiProperty({ example: 20 })
  limit: number;

  @ApiProperty({ example: 1 })
  totalPages: number;

  constructor(partial: PaginatedArFichesEntity) {
    Object.assign(this, partial);
  }
}

/** One passage returned to the AR evidence / search (same fields as a search passage). */
export class ArPassageEntity {
  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174010' })
  documentId: string;

  @ApiProperty({ example: 'Pump maintenance manual' })
  documentTitle: string;

  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174012' })
  versionId: string;

  @ApiPropertyOptional({ example: 2, nullable: true, type: Number, description: 'Version number when known' })
  versionNumber: number | null;

  @ApiProperty({ example: 'application/pdf' })
  mimeType: string;

  @ApiProperty({ example: 12 })
  pageNumber: number;

  @ApiProperty({ example: 'page-12' })
  pageOrImageId: string;

  @ApiPropertyOptional({ example: 'Power switch', nullable: true, type: String })
  sectionTitle: string | null;

  @ApiProperty({ example: 'Press the red button to isolate the pump.' })
  excerpt: string;

  @ApiPropertyOptional({ type: () => CitationZoneEntity, nullable: true })
  zone: CitationZoneEntity | null;

  constructor(partial: Partial<ArPassageEntity>) {
    Object.assign(this, partial);
  }
}

/** Result of an evidence lookup for a step or a free query ("Voir la preuve"). */
export class ArEvidenceEntity {
  @ApiProperty({ example: 'power switch steps', description: 'Query actually searched' })
  query: string;

  @ApiProperty({ example: true, description: 'False when no passage of the fiche space supports the step' })
  found: boolean;

  @ApiProperty({ type: [ArPassageEntity], description: 'Best passages, most relevant first (max 3)' })
  passages: ArPassageEntity[];

  constructor(partial: Partial<ArEvidenceEntity>) {
    Object.assign(this, partial);
    this.passages = partial.passages ?? [];
  }
}

/** Result of the markerless recognition of a camera frame. */
export class ArRecognitionEntity {
  @ApiProperty({ example: true })
  matched: boolean;

  @ApiPropertyOptional({ example: 'not_configured', nullable: true, type: String, description: 'Why recognition did not match' })
  reason: string | null;

  @ApiPropertyOptional({ example: '123e4567-e89b-12d3-a456-426614174020', nullable: true, type: String })
  ficheId: string | null;

  @ApiPropertyOptional({ example: 'Lab pump P-12', nullable: true, type: String })
  ficheTitle: string | null;

  @ApiPropertyOptional({ example: '123e4567-e89b-12d3-a456-426614174011', nullable: true, type: String })
  spaceId: string | null;

  constructor(partial: Partial<ArRecognitionEntity>) {
    Object.assign(this, partial);
  }
}

/** A confirmed step as snapshotted in the intervention history. */
export class ConfirmedArStepEntity {
  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174030' })
  stepId: string;

  @ApiProperty({ example: 'Switch off the power' })
  title: string;

  @ApiProperty({ example: 0 })
  position: number;

  @ApiProperty({ example: '2026-12-30T12:05:00.000Z' })
  confirmedAt: string;
}

export class ArInterventionEntity {
  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174040' })
  id: string;

  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174020' })
  ficheId: string;

  @ApiProperty({ example: 'Lab pump P-12' })
  ficheTitle: string;

  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174011' })
  spaceId: string;

  @ApiProperty({ example: 'Maintenance' })
  spaceName: string;

  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174001' })
  schoolId: string;

  @ApiProperty({ example: 'Demo School A' })
  schoolName: string;

  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174000' })
  userId: string;

  @ApiPropertyOptional({ example: 'staff@demo-a.edu', nullable: true, type: String })
  userEmail: string | null;

  @ApiPropertyOptional({ example: 'Field Tech', nullable: true, type: String })
  userFullName: string | null;

  @ApiPropertyOptional({ example: 'device-uuid', nullable: true, type: String })
  deviceId: string | null;

  @ApiProperty({ enum: AR_INTERVENTION_STATUSES, example: 'completed' })
  status: string;

  @ApiProperty({ type: [ConfirmedArStepEntity] })
  confirmedSteps: ConfirmedArStepEntity[];

  @ApiPropertyOptional({ example: 'Replaced the seal, no leak.', nullable: true, type: String })
  note: string | null;

  @ApiPropertyOptional({ example: '/ar/interventions/123.../photo', nullable: true, type: String })
  photoUrl: string | null;

  @ApiProperty({ type: [Object], description: 'Photo annotations [{ x, y, label }] in 0..1 coordinates' })
  photoAnnotations: ArPhotoAnnotation[];

  @ApiProperty({ example: '2026-12-30T12:00:00.000Z' })
  startedAt: Date;

  @ApiPropertyOptional({ example: '2026-12-30T12:20:00.000Z', nullable: true, type: Date })
  completedAt: Date | null;

  @ApiProperty({ example: '2026-12-30T12:00:00.000Z' })
  createdAt: Date;

  @ApiProperty({ example: '2026-12-30T12:20:00.000Z' })
  updatedAt: Date;

  constructor(partial: Partial<ArInterventionEntity>) {
    Object.assign(this, partial);
    this.confirmedSteps = partial.confirmedSteps ?? [];
    this.photoAnnotations = partial.photoAnnotations ?? [];
  }
}

export class PaginatedArInterventionsEntity {
  @ApiProperty({ type: [ArInterventionEntity] })
  data: ArInterventionEntity[];

  @ApiProperty({ example: 1 })
  total: number;

  @ApiProperty({ example: 1 })
  page: number;

  @ApiProperty({ example: 20 })
  limit: number;

  @ApiProperty({ example: 1 })
  totalPages: number;

  constructor(partial: PaginatedArInterventionsEntity) {
    Object.assign(this, partial);
  }
}
