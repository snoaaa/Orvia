import { SyncEntityType } from '@prisma/client';

/** The entity types of a sync in the order they are sent (the order of the enum): a parent before its children. */
export const SYNC_ENTITY_TYPES: readonly SyncEntityType[] = Object.values(SyncEntityType);

/** Where a device stands in the change list of its user. */
export interface SyncCursor {
  feedId: string;
  /** Changes numbered up to `from` are on the device. */
  from: number;
  /** While a list is being sent page by page: its end, and the last item of the previous page. */
  page?: { to: number; type: SyncEntityType; id: string };
}

const isSeq = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 191;

/** Opaque to the app. It holds no secret: it only works for the user whose list it names. */
export function encodeSyncCursor({ feedId, from, page }: SyncCursor): string {
  const parts = page ? [feedId, from, page.to, SYNC_ENTITY_TYPES.indexOf(page.type), page.id] : [feedId, from];
  return Buffer.from(JSON.stringify(parts), 'utf8').toString('base64url');
}

/** Null when the text is not a cursor. */
export function decodeSyncCursor(text: string): SyncCursor | null {
  let parts: unknown;
  try {
    parts = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!Array.isArray(parts) || (parts.length !== 2 && parts.length !== 5)) return null;
  const [feedId, from, to, typeIndex, id] = parts as unknown[];
  if (!isId(feedId) || !isSeq(from)) return null;
  if (parts.length === 2) return { feedId, from };
  const type = isSeq(typeIndex) ? SYNC_ENTITY_TYPES[typeIndex] : undefined;
  if (!isSeq(to) || to < from || !type || !isId(id)) return null;
  return { feedId, from, page: { to, type, id } };
}
