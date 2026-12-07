import { createHash, randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { getRequestId, sanitizeRequestId } from '../../common/observability/index.js';

export type DocumentLifecycleEventType =
  | 'version.uploaded'
  | 'version.replaced'
  | 'version.retried'
  | 'document.deleted'
  | 'document.unpublished'
  | 'document.access_changed'
  | 'space.deleted'
  | 'space.reindex';

export type RagIngestAction = 'index' | 'reindex' | 'delete' | 'update_access';

export type RagAccessTargetType = 'school' | 'role' | 'class' | 'group' | 'user';

export type RagLanguageHint = 'fr' | 'en';

export interface RagAccessRuleSnapshot {
  type: RagAccessTargetType;
  targetId: string;
}

export interface RagIngestWirePayload {
  contractVersion: string;
  requestId: string | null;
  action: RagIngestAction;
  idempotencyKey: string;
  schoolId: string;
  spaceId: string;
  documentId: string;
  versionId: string;
  versionNo: number;
  storageKey: string;
  mimeType: string;
  checksum: string;
  languageHint: RagLanguageHint | null;
  accessRules: RagAccessRuleSnapshot[];
}

export interface RecordLifecycleEventInput {
  eventType: DocumentLifecycleEventType;
  schoolId: string;
  spaceId: string;
  documentId?: string | null;
  versionId?: string | null;
  versionNo?: number | null;
  storageKey?: string | null;
  mimeType?: string | null;
  checksum?: string | null;
  languageHint?: string | null;
  accessRules?: readonly RagAccessRuleSnapshot[];
  actionOverride?: 'index' | 'reindex';
  requestId?: string | null;
  idempotencyKey?: string;
  maxAttempts?: number;
}

export const RAG_INGEST_CONTRACT_VERSION = '1.0';
const SHA256_HEX_RE = /^[a-fA-F0-9]{64}$/;
const MIME_TYPE_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;
const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

const ACTION_BY_EVENT_TYPE: Record<DocumentLifecycleEventType, RagIngestAction> = {
  'version.uploaded': 'index',
  'version.replaced': 'reindex',
  'version.retried': 'index',
  'document.deleted': 'delete',
  'document.unpublished': 'delete',
  'document.access_changed': 'update_access',
  'space.deleted': 'delete',
  'space.reindex': 'reindex',
};

export function actionForLifecycleEvent(eventType: DocumentLifecycleEventType): RagIngestAction {
  return ACTION_BY_EVENT_TYPE[eventType];
}

export function normalizeIdentifier(value: string): string {
  return value.trim().toLowerCase();
}

export function normalizeLanguageHint(raw: string | null | undefined): RagLanguageHint | null {
  const cleaned = (raw ?? '').trim().toLowerCase();
  if (cleaned === 'fr' || cleaned === 'en') {
    return cleaned;
  }
  return null;
}

export function normalizeStorageKey(rawKey: string | null | undefined, fallbackKey: string): string {
  const candidate = (rawKey ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  const segments = candidate.split('/').filter((segment) => segment.length > 0);
  if (segments.length === 0 || segments.includes('..')) {
    return fallbackKey;
  }
  return segments.join('/').slice(0, 512);
}

export function normalizeMimeType(rawMimeType: string | null | undefined): string {
  const lowered = (rawMimeType ?? '').trim().toLowerCase();
  if (MIME_TYPE_RE.test(lowered)) {
    return lowered.slice(0, 255);
  }
  return 'application/octet-stream';
}

export function normalizeChecksum(rawChecksum: string | null | undefined, fallbackSeed: string): string {
  const cleaned = (rawChecksum ?? '').trim();
  if (SHA256_HEX_RE.test(cleaned)) {
    return cleaned.toLowerCase();
  }
  return createHash('sha256').update(cleaned || fallbackSeed, 'utf8').digest('hex');
}

export function buildIdempotencyKey(params: {
  eventId: string;
  eventType: DocumentLifecycleEventType;
  spaceId: string;
  documentId: string | null;
  versionId: string | null;
  explicitKey?: string;
}): string {
  if (params.explicitKey && params.explicitKey.trim().length > 0) {
    return params.explicitKey.trim().slice(0, MAX_IDEMPOTENCY_KEY_LENGTH);
  }

  let raw: string;
  switch (params.eventType) {
    case 'version.uploaded':
    case 'version.replaced':
      raw = `${params.eventType}:${params.documentId ?? params.spaceId}:${params.versionId ?? params.eventId}`;
      break;
    case 'version.retried':
      raw = `version.retried:${params.eventId}:${params.versionId ?? params.documentId ?? params.spaceId}`;
      break;
    case 'document.deleted':
    case 'document.unpublished':
    case 'document.access_changed':
      raw = `${params.eventType}:${params.documentId ?? params.spaceId}:${params.eventId}`;
      break;
    case 'space.deleted':
      raw = `space.deleted:${params.spaceId}:${params.documentId ?? params.eventId}`;
      break;
    case 'space.reindex':
      raw = `space.reindex:${params.eventId}:${params.versionId ?? params.documentId ?? params.spaceId}`;
      break;
  }
  return raw.slice(0, MAX_IDEMPOTENCY_KEY_LENGTH);
}

export function buildOutboxRecordCreateInput(
  input: RecordLifecycleEventInput,
  defaultMaxAttempts = 10,
): Prisma.DocumentOutboxEventCreateInput {
  const eventId = randomUUID();
  const action =
    input.eventType === 'space.reindex' && input.actionOverride
      ? input.actionOverride
      : actionForLifecycleEvent(input.eventType);
  const schoolId = normalizeIdentifier(input.schoolId);
  const spaceId = normalizeIdentifier(input.spaceId);
  const documentId = input.documentId ? normalizeIdentifier(input.documentId) : null;
  const versionId = input.versionId ? normalizeIdentifier(input.versionId) : null;
  const versionNo = typeof input.versionNo === 'number' && Number.isFinite(input.versionNo) && input.versionNo >= 1
    ? Math.trunc(input.versionNo)
    : null;

  const idempotencyKey = buildIdempotencyKey({
    eventId,
    eventType: input.eventType,
    spaceId,
    documentId,
    versionId,
    explicitKey: input.idempotencyKey,
  });

  const activeRequestId = input.requestId ?? getRequestId();
  const requestId = sanitizeRequestId(activeRequestId);

  const wireDocumentId = documentId ?? spaceId;
  const wireVersionId = versionId ?? documentId ?? spaceId;
  const fallbackStorageKey = documentId
    ? `documents/${wireDocumentId}/no-version`
    : `spaces/${spaceId}/deleted`;

  const payload: RagIngestWirePayload = {
    contractVersion: RAG_INGEST_CONTRACT_VERSION,
    requestId,
    action,
    idempotencyKey,
    schoolId,
    spaceId,
    documentId: wireDocumentId,
    versionId: wireVersionId,
    versionNo: versionNo ?? 1,
    storageKey: normalizeStorageKey(input.storageKey, fallbackStorageKey),
    mimeType: normalizeMimeType(input.mimeType),
    checksum: normalizeChecksum(input.checksum, `${input.eventType}:${wireDocumentId}:${wireVersionId}`),
    languageHint: normalizeLanguageHint(input.languageHint),
    accessRules: (input.accessRules ?? []).map((rule) => ({
      type: rule.type,
      targetId: normalizeIdentifier(rule.targetId),
    })),
  };

  return {
    id: eventId,
    eventType: input.eventType,
    action,
    idempotencyKey,
    requestId,
    schoolId,
    spaceId,
    documentId,
    versionId,
    versionNo,
    payload: payload as unknown as Prisma.InputJsonValue,
    status: 'pending',
    attempts: 0,
    maxAttempts: Math.max(1, Math.trunc(input.maxAttempts ?? defaultMaxAttempts)),
    nextAttemptAt: new Date(),
  };
}
