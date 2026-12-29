import type { Prisma, SyncEntityType } from '@prisma/client';
import { createHash } from 'node:crypto';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { grantsPermission } from '../../auth/utils/permission-rules.util.js';
import { canInSchool, schoolIdFilter } from '../../auth/utils/school-scope.util.js';
import { ConversationMapper, MessageMapper } from '../../conversations/mappers/index.js';
import { MESSAGE_INCLUDE, resolveCitationVisibilityOptions } from '../../conversations/services/conversations.service.js';
import { DocumentMapper, DocumentVersionMapper, SpaceMapper } from '../../documents/mappers/index.js';
import { ACTIVE_DOCUMENT, ACTIVE_SPACE } from '../../documents/utils/active-space.util.js';
import { AVAILABLE_STATUS } from '../../documents/utils/document-filters.util.js';
import { visibleDocumentsWhere } from '../../documents/utils/document-visibility.util.js';
import { buildVisibilityContext, buildVisibleSpacesWhere } from '../../documents/utils/space-visibility.util.js';
import { SyncAccessEntity, type SyncData, SyncDocumentEntity, SyncSavedAnswerEntity } from '../entities/sync-page.entity.js';

type Tx = Prisma.TransactionClient;

/**
 * One kind of data of the sync (#284). Both functions apply the visibility rule of the matching list route
 * (`GET /documents`, `GET /conversations`, ...), so a sync never sends more than the app can read online.
 */
export interface SyncSource {
  /** Everything the user can see now: id -> hash of all that `load` returns for it. */
  snapshot(tx: Tx, actor: AuthenticatedUser): Promise<Map<string, string>>;
  /** The content to send for some ids. An id the user can no longer see is left out. */
  load(tx: Tx, actor: AuthenticatedUser, ids: string[]): Promise<Map<string, SyncData>>;
}

const fingerprint = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
const byId = <T extends { id: string }, V>(rows: T[], value: (row: T) => V) => new Map(rows.map((row) => [row.id, value(row)]));

const spacesWhere = (actor: AuthenticatedUser) => buildVisibleSpacesWhere(buildVisibilityContext(actor));

function documentsWhere(actor: AuthenticatedUser): Prisma.DocumentWhereInput {
  const schoolId = schoolIdFilter(actor, 'documents:read');
  const visible = visibleDocumentsWhere(actor);
  return {
    AND: [ACTIVE_DOCUMENT, ...(schoolId ? [{ space: { ...ACTIVE_SPACE, schoolId } }] : []), ...(visible ? [visible] : [])],
  };
}

/** Which versions `actor` gets of a document: every one as its manager, only the available ones as a reader. */
function shownVersions<V extends { id: string; status: string }>(
  actor: AuthenticatedUser,
  doc: { currentVersionId: string | null; space: { schoolId: string }; versions: V[] },
) {
  const manages = canInSchool(actor, 'documents:manage', doc.space.schoolId);
  const versions = manages ? doc.versions : doc.versions.filter((v) => v.status === AVAILABLE_STATUS);
  const current = (manages ? versions.find((v) => v.id === doc.currentVersionId) : versions[0]) ?? null;
  return { manages, versions, current };
}

/** The user's own active conversations; none without `conversations:read`. */
function conversationsWhere(actor: AuthenticatedUser): Prisma.ConversationWhereInput {
  return grantsPermission(actor.permissions, 'conversations:read')
    ? { userId: actor.id, deletedAt: null }
    : { id: { in: [] } };
}
const messagesWhere = (actor: AuthenticatedUser): Prisma.MessageWhereInput => ({
  deletedAt: null,
  conversation: conversationsWhere(actor),
});
const savedAnswersWhere = (actor: AuthenticatedUser): Prisma.SavedAnswerWhereInput => ({
  userId: actor.id,
  message: messagesWhere(actor),
});

/** The roles, permissions and schools of the user (#285), in a fixed order so that only a real change counts. */
function accessOf(actor: AuthenticatedUser): SyncAccessEntity {
  return new SyncAccessEntity({
    roles: [...new Set(actor.assignments.map((a) => a.role))].sort(),
    permissions: [...actor.permissions].sort(),
    schools: (actor.schools ?? [])
      .map(({ id, name }) => ({ id, name }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  });
}

const CONVERSATION_INCLUDE = {
  space: { select: { name: true } },
  _count: { select: { messages: { where: { deletedAt: null } } } },
} satisfies Prisma.ConversationInclude;

const NOTHING: SyncSource = { snapshot: async () => new Map(), load: async () => new Map() };

const SYNC_SOURCES: Record<SyncEntityType, SyncSource> = {
  access: {
    snapshot: async (_tx, actor) => new Map([[actor.id, fingerprint(accessOf(actor))]]),
    load: async (_tx, actor) => new Map([[actor.id, accessOf(actor)]]),
  },

  space: {
    async snapshot(tx, actor) {
      const rows = await tx.space.findMany({ where: spacesWhere(actor), select: { id: true, updatedAt: true } });
      return byId(rows, (s) => fingerprint(s.updatedAt));
    },
    async load(tx, actor, ids) {
      const rows = await tx.space.findMany({ where: { AND: [{ id: { in: ids } }, spacesWhere(actor)] } });
      return byId(rows, (s) => SpaceMapper.toEntity(s));
    },
  },

  document: {
    async snapshot(tx, actor) {
      const rows = await tx.document.findMany({
        where: documentsWhere(actor),
        select: {
          id: true,
          updatedAt: true,
          currentVersionId: true,
          space: { select: { schoolId: true } },
          versions: { select: { id: true, status: true, statusError: true, updatedAt: true }, orderBy: { versionNo: 'desc' } },
        },
      });
      return byId(rows, (d) => {
        const { manages, versions, current } = shownVersions(actor, d);
        return fingerprint(
          d.updatedAt,
          manages,
          current?.id,
          versions.map((v) => [v.id, v.updatedAt, v.status, manages ? (v.statusError ?? null) : null]),
        );
      });
    },
    async load(tx, actor, ids) {
      const rows = await tx.document.findMany({
        where: { AND: [{ id: { in: ids } }, documentsWhere(actor)] },
        include: { space: { select: { schoolId: true } }, versions: { orderBy: { versionNo: 'desc' } } },
      });
      return byId(rows, (d) => {
        const { manages, versions, current } = shownVersions(actor, d);
        const options = { forReader: !manages };
        const shown = versions.map((v) => DocumentVersionMapper.toEntity(v, options));
        return new SyncDocumentEntity(Object.assign(DocumentMapper.toEntity(d, current, options), { versions: shown }));
      });
    },
  },

  conversation: {
    async snapshot(tx, actor) {
      const rows = await tx.conversation.findMany({
        where: conversationsWhere(actor),
        select: { id: true, updatedAt: true, ...CONVERSATION_INCLUDE },
      });
      return byId(rows, (c) => fingerprint(c.updatedAt, c.space.name, c._count.messages));
    },
    async load(tx, actor, ids) {
      const rows = await tx.conversation.findMany({
        where: { AND: [{ id: { in: ids } }, conversationsWhere(actor)] },
        include: CONVERSATION_INCLUDE,
      });
      return byId(rows, (c) => ConversationMapper.toEntity(c));
    },
  },

  message: {
    async snapshot(tx, actor) {
      const rows = await tx.message.findMany({
        where: messagesWhere(actor),
        select: {
          id: true,
          updatedAt: true,
          notEnoughEvidence: true,
          references: {
            orderBy: { marker: 'asc' },
            select: { id: true, documentVersion: MESSAGE_INCLUDE.references.include.documentVersion },
          },
        },
      });
      // The sources of an answer change without the answer: a document renamed, deleted or no longer shared.
      const options = await resolveCitationVisibilityOptions(tx, actor, rows);
      return byId(rows, (m) =>
        fingerprint(
          m.updatedAt,
          m.notEnoughEvidence
            ? []
            : m.references.map(({ id, documentVersion }) => {
                const unused = { marker: 0, pageOrImageId: '', excerpt: '', coordinates: null };
                const { documentName, unavailableReason } = MessageMapper.toCitationEntity(
                  { id, documentVersionId: documentVersion.id, documentVersion, ...unused },
                  options,
                );
                return [id, documentName, unavailableReason];
              }),
        ),
      );
    },
    async load(tx, actor, ids) {
      const rows = await tx.message.findMany({
        where: { AND: [{ id: { in: ids } }, messagesWhere(actor)] },
        include: MESSAGE_INCLUDE,
      });
      const options = await resolveCitationVisibilityOptions(tx, actor, rows);
      return byId(rows, (m) => MessageMapper.toEntity(m, options));
    },
  },

  saved_answer: {
    async snapshot(tx, actor) {
      const rows = await tx.savedAnswer.findMany({
        where: savedAnswersWhere(actor),
        select: { id: true, updatedAt: true, message: { select: { conversation: { select: { title: true } } } } },
      });
      return byId(rows, (s) => fingerprint(s.updatedAt, s.message.conversation.title));
    },
    async load(tx, actor, ids) {
      const rows = await tx.savedAnswer.findMany({
        where: { AND: [{ id: { in: ids } }, savedAnswersWhere(actor)] },
        include: { message: { select: { conversation: { select: { id: true, title: true } } } } },
      });
      return byId(
        rows,
        (s) =>
          new SyncSavedAnswerEntity({
            id: s.id,
            messageId: s.messageId,
            conversationId: s.message.conversation.id,
            conversationTitle: s.message.conversation.title,
            createdAt: s.createdAt,
            updatedAt: s.updatedAt,
          }),
      );
    },
  },
};

/**
 * What `actor` can keep on a device (#285). Without `sync:execute` that is only their `access`: a user whose role no
 * longer allows it must still be told to remove the rest, which a refusal would not do.
 */
export const syncSourceFor = (type: SyncEntityType, actor: AuthenticatedUser): SyncSource =>
  type === 'access' || grantsPermission(actor.permissions, 'sync:execute') ? SYNC_SOURCES[type] : NOTHING;
