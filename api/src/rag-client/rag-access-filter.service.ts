import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.js';
import { schoolsWithPermission } from '../auth/utils/school-scope.util.js';
import { emitStructuredStageLog, getRequestId, sanitizeRequestId } from '../common/observability/index.js';
import { QUESTION_MAX_SPACES } from '../conversations/dto/ask-question.dto.js';
import { PrismaService } from '../database/prisma.service.js';
import { normalizeLanguageHint } from '../documents/outbox/document-outbox.types.js';
import { ACTIVE_DOCUMENT, ACTIVE_SPACE } from '../documents/utils/active-space.util.js';
import { AVAILABLE_STATUS } from '../documents/utils/document-filters.util.js';
import {
  buildPublishedDocumentWhere,
  buildVisibilityContext,
  buildVisibleSpacesWhere,
  type VisibilityContext,
} from '../documents/utils/space-visibility.util.js';
import type {
  RagAccessFilter,
  RagAnswerResponse,
  RagConversationTurn,
  RagLanguage,
  RagQueryRequest,
} from './rag-client.types.js';

const MAX_RECENT_TURNS_CAP = 20;
const DEFAULT_RECENT_TURNS_LIMIT = 10;
const MAX_TURN_CONTENT_LENGTH = 8000;
const MAX_ROLLING_SUMMARY_LENGTH = 4000;
const SUMMARY_TURN_SNIPPET_LENGTH = 240;

export interface BuildUserRagQueryInput {
  actor: AuthenticatedUser;
  conversationId: string;
  conversationSpaceId: string | null;
  messageId: string;
  question: string;
  requestedSpaceIds?: readonly string[];
  requestId?: string | null;
  contractVersion?: string;
  preferredDocumentIds?: readonly string[];
  /** Language of the person asking (#305): it wins over the language of the space. */
  userLanguage?: RagLanguage | null;
  fallbackLanguage?: RagLanguage;
  rollingSummary?: string | null;
  excludeMessageIds?: readonly string[];
  maxRecentTurns?: number;
  trace?: boolean;
  stream?: boolean;
}

export interface BuiltUserRagQueryContext {
  hasAccess: boolean;
  emptyAccessReason: 'no_assignments' | 'no_permitted_spaces' | 'no_requested_spaces' | null;
  requestId: string;
  accessFilter: RagAccessFilter;
  authorizedSpaceIds: string[];
  accessFilterSha256: string;
  language: RagLanguage;
  recentTurns: RagConversationTurn[];
  rollingSummary: string | null;
  queryRequest: RagQueryRequest | null;
}

/**
 * Compute a deterministic, content-agnostic SHA-256 hash of an effective RAG access filter & space list (#219).
 * Used in observability logs so filter scopes and identifiers are never emitted in plaintext.
 */
export function hashRagAccessFilter(
  accessFilter: RagAccessFilter,
  spaceIds: readonly string[],
): string {
  const normalizedRoleIds = Array.isArray(accessFilter.roleIds)
    ? [...new Set(accessFilter.roleIds.map((id) => id.trim().toLowerCase()))].sort()
    : [];
  const canonical = {
    userId: accessFilter.userId.trim().toLowerCase(),
    allowAllSchools: Boolean(accessFilter.allowAllSchools),
    schoolIds: [...new Set(accessFilter.schoolIds.map((id) => id.trim().toLowerCase()))].sort(),
    roleNames: [...new Set(accessFilter.roleNames.map((r) => r.trim()))].sort(),
    ...(normalizedRoleIds.length > 0 ? { roleIds: normalizedRoleIds } : {}),
    groupIds: [...new Set(accessFilter.groupIds.map((id) => id.trim().toLowerCase()))].sort(),
    ...(accessFilter.managedSchoolIds?.length
      ? { managedSchoolIds: [...new Set(accessFilter.managedSchoolIds.map((id) => id.trim().toLowerCase()))].sort() }
      : {}),
    spaceIds: [...new Set(spaceIds.map((id) => id.trim().toLowerCase()))].sort(),
  };
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

const REVOKED_SOURCES_MESSAGE: Record<RagLanguage, string> = {
  en: 'The sources of this answer are no longer available to you. Ask your question again to search the documents you can read.',
  fr: 'Les sources de cette réponse ne vous sont plus accessibles. Posez à nouveau votre question pour chercher dans les documents que vous pouvez lire.',
};

function buildEmptyAccessAnswer(params: {
  requestId: string;
  conversationId: string;
  messageId: string;
  language: RagLanguage;
  contractVersion: string;
}): RagAnswerResponse {
  const now = new Date().toISOString();
  const content =
    params.language === 'en'
      ? 'You do not currently have access to any published documents in the selected scope, so no search could be performed.'
      : 'Vous n’avez actuellement accès à aucun document publié dans le périmètre sélectionné ; aucune recherche n’a été effectuée.';

  return {
    contractVersion: params.contractVersion,
    requestId: params.requestId,
    id: params.messageId.trim().toLowerCase(),
    conversationId: params.conversationId.trim().toLowerCase(),
    role: 'assistant',
    content,
    modelUsed: 'policy-no-access',
    status: 'done',
    notEnoughEvidence: true,
    citations: [],
    retrievedPassages: [],
    metrics: {
      modelUsed: 'policy-no-access',
      latencyTotalMs: 0,
      retrievalMs: 0,
      rerankMs: 0,
      generationMs: 0,
      tokensIn: 0,
      tokensOut: 0,
      cost: 0,
      chunksRetrieved: 0,
      chunksUsed: 0,
      citationsValid: 0,
      citationsInvalid: 0,
      insufficientEvidence: true,
      status: 'success',
    },
    createdAt: now,
    updatedAt: now,
  };
}

function buildReadableDocumentsWhere(
  actor: AuthenticatedUser,
  ctx: VisibilityContext,
): Prisma.DocumentWhereInput {
  if (ctx.all) {
    return {
      ...ACTIVE_DOCUMENT,
      versions: { some: { status: AVAILABLE_STATUS } },
    };
  }

  const branches: Prisma.DocumentWhereInput[] = [];
  if (ctx.manageSchoolIds.length > 0) {
    branches.push({
      ...ACTIVE_DOCUMENT,
      versions: { some: { status: AVAILABLE_STATUS } },
      space: { schoolId: { in: ctx.manageSchoolIds } },
    });
  }
  if (ctx.grants.length > 0) {
    branches.push(buildPublishedDocumentWhere(ctx.grants));
  }
  if (branches.length === 0) {
    return { id: { in: [] } };
  }
  return branches.length === 1 ? branches[0] : { OR: branches };
}

function resolvePermittedRoles(
  actor: AuthenticatedUser,
  ctx: VisibilityContext,
  scopedSchoolIds: readonly string[],
): { roleNames: string[]; roleIds: string[] } {
  let sourceAssignments = actor.assignments;
  if (!ctx.all) {
    const allowedTargetSchools = new Set(scopedSchoolIds.map((s) => s.toLowerCase()));
    const permittedSchools = new Set<string>(
      [...ctx.manageSchoolIds, ...ctx.grants.map((g) => g.schoolId)]
        .map((s) => s.toLowerCase())
        .filter((s) => allowedTargetSchools.size === 0 || allowedTargetSchools.has(s)),
    );
    const readableSchools = schoolsWithPermission(actor, 'spaces:read');
    const manageSchools = schoolsWithPermission(actor, 'documents:manage');

    sourceAssignments = actor.assignments.filter((assignment) => {
      const schoolLower = assignment.schoolId?.toLowerCase();
      if (!schoolLower || !permittedSchools.has(schoolLower)) return false;
      return (
        readableSchools === 'all' ||
        readableSchools.map((s) => s.toLowerCase()).includes(schoolLower) ||
        manageSchools === 'all' ||
        manageSchools.map((s) => s.toLowerCase()).includes(schoolLower)
      );
    });
  }

  const roleNames = [
    ...new Set(sourceAssignments.map((a) => a.role.trim()).filter((r) => r.length > 0)),
  ].sort();
  const roleIds = [
    ...new Set(
      sourceAssignments
        .map((a) => a.roleId?.trim().toLowerCase() ?? '')
        .filter((id) => id.length > 0),
    ),
  ].sort();

  return { roleNames, roleIds };
}

function condenseTurnsIntoSummary(turns: readonly RagConversationTurn[]): string | null {
  if (turns.length === 0) return null;
  const parts: string[] = [];
  let totalLen = 0;
  for (const turn of turns) {
    const prefix = turn.role === 'user' ? 'User' : 'Assistant';
    const compact = turn.content.replace(/\s+/g, ' ').trim().slice(0, SUMMARY_TURN_SNIPPET_LENGTH);
    if (!compact) continue;
    const line = `${prefix}: ${compact}`;
    if (totalLen + line.length + 1 > MAX_ROLLING_SUMMARY_LENGTH) {
      break;
    }
    parts.push(line);
    totalLen += line.length + 1;
  }
  const summary = parts.join('\n').trim();
  return summary.length > 0 ? summary.slice(0, MAX_ROLLING_SUMMARY_LENGTH) : null;
}

/**
 * Server-side builder for authenticated user RAG requests (#219, §4.7).
 * Computes access filters (schools, groups, roles, spaces, published-only, not deleted) exclusively
 * from the signed-in `AuthenticatedUser` + shared document visibility rules, attaches conversation language,
 * bounded turns, and rolling summary, and logs only the filter SHA-256 hash.
 */
@Injectable()
export class RagAccessFilterService {
  private readonly logger = new Logger(RagAccessFilterService.name);

  constructor(@Optional() private readonly prisma?: PrismaService) {}

  async buildUserQueryContext(input: BuildUserRagQueryInput): Promise<BuiltUserRagQueryContext> {
    if (!input.question.trim()) {
      throw new BadRequestException('Question cannot be blank');
    }
    const startedAt = performance.now();
    const requestId = sanitizeRequestId(input.requestId ?? getRequestId());
    const contractVersion = input.contractVersion ?? '1.0';
    const userLanguage = normalizeLanguageHint(input.userLanguage);
    const fallbackLanguage: RagLanguage = userLanguage ?? normalizeLanguageHint(input.fallbackLanguage) ?? 'fr';
    const ctx = buildVisibilityContext(input.actor);

    const candidateSpaces = this.resolveCandidateSpaceIds(input.requestedSpaceIds, input.conversationSpaceId);
    const hasIdentityGrant = ctx.all || ctx.manageSchoolIds.length > 0 || ctx.grants.length > 0;

    if (!hasIdentityGrant || candidateSpaces.length === 0) {
      const emptyFilter: RagAccessFilter = {
        userId: input.actor.id.trim().toLowerCase(),
        schoolIds: [],
        roleNames: [],
        groupIds: [],
        allowAllSchools: false,
      };
      const reason = !hasIdentityGrant ? 'no_assignments' : 'no_requested_spaces';
      const filterHash = hashRagAccessFilter(emptyFilter, []);
      this.logFilterDecision(requestId, startedAt, {
        hasAccess: false,
        reason,
        accessFilterSha256: filterHash,
        spaceCount: 0,
        turnsCount: 0,
        hasSummary: false,
        language: fallbackLanguage,
      });
      return {
        hasAccess: false,
        emptyAccessReason: reason,
        requestId,
        accessFilter: emptyFilter,
        authorizedSpaceIds: [],
        accessFilterSha256: filterHash,
        language: fallbackLanguage,
        recentTurns: [],
        rollingSummary: null,
        queryRequest: null,
      };
    }

    const authorizedSpacesAll = await this.loadAuthorizedPublishedSpaces(input.actor, ctx, candidateSpaces);
    const authorizedSpaces = authorizedSpacesAll.slice(0, QUESTION_MAX_SPACES);

    if (authorizedSpaces.length === 0) {
      const noSpaceRoles = resolvePermittedRoles(input.actor, ctx, []);
      const noSpaceFilter: RagAccessFilter = {
        userId: input.actor.id.trim().toLowerCase(),
        schoolIds: ctx.all ? [] : [...new Set([...ctx.manageSchoolIds, ...ctx.grants.map((g) => g.schoolId)])].sort(),
        roleNames: noSpaceRoles.roleNames,
        ...(noSpaceRoles.roleIds.length > 0 ? { roleIds: noSpaceRoles.roleIds } : {}),
        groupIds: [],
        allowAllSchools: ctx.all,
      };
      const filterHash = hashRagAccessFilter(noSpaceFilter, []);
      this.logFilterDecision(requestId, startedAt, {
        hasAccess: false,
        reason: 'no_permitted_spaces',
        accessFilterSha256: filterHash,
        spaceCount: 0,
        turnsCount: 0,
        hasSummary: false,
        language: fallbackLanguage,
      });
      return {
        hasAccess: false,
        emptyAccessReason: 'no_permitted_spaces',
        requestId,
        accessFilter: noSpaceFilter,
        authorizedSpaceIds: [],
        accessFilterSha256: filterHash,
        language: fallbackLanguage,
        recentTurns: [],
        rollingSummary: null,
        queryRequest: null,
      };
    }

    const authorizedSpaceIds = authorizedSpaces.map((s) => s.id.toLowerCase());
    const authorizedSchoolIds = [
      ...new Set(authorizedSpaces.map((s) => s.schoolId.toLowerCase())),
    ].sort();
    const activeGroupIds = await this.loadActiveGroupIds(input.actor, ctx, authorizedSchoolIds);
    const { roleNames: permittedRoleNames, roleIds: permittedRoleIds } = resolvePermittedRoles(
      input.actor,
      ctx,
      authorizedSchoolIds,
    );

    const accessFilter: RagAccessFilter = {
      userId: input.actor.id.trim().toLowerCase(),
      schoolIds: authorizedSchoolIds,
      roleNames: permittedRoleNames,
      ...(permittedRoleIds.length > 0 ? { roleIds: permittedRoleIds } : {}),
      groupIds: activeGroupIds,
      allowAllSchools: ctx.all,
    };

    const primarySpace =
      authorizedSpaces.find((s) => s.id.toLowerCase() === input.conversationSpaceId?.trim().toLowerCase()) ??
      authorizedSpaces[0];
    const language: RagLanguage = userLanguage ?? normalizeLanguageHint(primarySpace?.language) ?? fallbackLanguage;

    const { recentTurns, rollingSummary } = await this.loadConversationHistoryContext({
      conversationId: input.conversationId,
      excludeMessageIds: input.excludeMessageIds,
      maxRecentTurns: input.maxRecentTurns ?? DEFAULT_RECENT_TURNS_LIMIT,
      explicitRollingSummary: input.rollingSummary,
    });

    const accessFilterSha256 = hashRagAccessFilter(accessFilter, authorizedSpaceIds);
    const queryRequest: RagQueryRequest = {
      contractVersion,
      requestId,
      conversationId: input.conversationId.trim().toLowerCase(),
      messageId: input.messageId.trim().toLowerCase(),
      question: input.question.trim(),
      spaceIds: authorizedSpaceIds,
      language,
      accessFilter,
      recentTurns,
      rollingSummary,
      preferredDocumentIds: input.preferredDocumentIds?.map((id) => id.trim().toLowerCase()),
      trace: input.trace ?? false,
      stream: input.stream ?? false,
    };

    this.logFilterDecision(requestId, startedAt, {
      hasAccess: true,
      reason: null,
      accessFilterSha256,
      spaceCount: authorizedSpaceIds.length,
      turnsCount: recentTurns.length,
      hasSummary: rollingSummary !== null,
      language,
    });

    return {
      hasAccess: true,
      emptyAccessReason: null,
      requestId,
      accessFilter,
      authorizedSpaceIds,
      accessFilterSha256,
      language,
      recentTurns,
      rollingSummary,
      queryRequest,
    };
  }

  /** Access filter of a corpus search (#281) in `schoolIds`, the schools of the documents the caller may read. */
  async buildSearchAccessFilter(actor: AuthenticatedUser, schoolIds: readonly string[]): Promise<RagAccessFilter> {
    const managed = schoolsWithPermission(actor, 'documents:manage');
    const userId = actor.id.trim().toLowerCase();
    if (managed === 'all') {
      return { userId, schoolIds: [], roleNames: [], groupIds: [], allowAllSchools: true };
    }
    const scoped = [...new Set(schoolIds.map((id) => id.trim().toLowerCase()))].sort();
    const assignments = actor.assignments.filter((a) => a.schoolId && scoped.includes(a.schoolId.toLowerCase()));
    const roleIds = [...new Set(assignments.flatMap((a) => (a.roleId ? [a.roleId.toLowerCase()] : [])))].sort();
    const managedSchoolIds = managed.map((id) => id.toLowerCase()).filter((id) => scoped.includes(id)).sort();
    return {
      userId,
      schoolIds: scoped,
      roleNames: [...new Set(assignments.map((a) => a.role))].sort(),
      ...(roleIds.length > 0 ? { roleIds } : {}),
      groupIds: await this.loadActiveGroupIds(actor, buildVisibilityContext(actor), scoped),
      ...(managedSchoolIds.length > 0 ? { managedSchoolIds } : {}),
      allowAllSchools: false,
    };
  }

  createEmptyAccessResponse(context: BuiltUserRagQueryContext, conversationId: string, messageId: string): RagAnswerResponse {
    return buildEmptyAccessAnswer({
      requestId: context.requestId,
      conversationId,
      messageId,
      language: context.language,
      contractVersion: '1.0',
    });
  }

  /**
   * Checks the sources of an answer again, against the access rules as they are now (#278). The search index
   * follows a rule change, a withdrawal or a deletion a few seconds later, so an answer may still quote a document
   * the reader can no longer open. Such an answer is replaced as a whole: its text comes from that document too.
   */
  async withholdRevokedSources(
    actor: AuthenticatedUser,
    context: BuiltUserRagQueryContext,
    answer: RagAnswerResponse,
  ): Promise<RagAnswerResponse> {
    if (typeof this.prisma?.document?.findMany !== 'function') return answer;
    const passages = answer.retrievedPassages ?? [];
    const documentIds = [
      ...new Set(
        [...answer.citations, ...passages].flatMap((source) => (source.documentId ? [source.documentId.toLowerCase()] : [])),
      ),
    ];
    if (documentIds.length === 0) return answer;

    const readable = await this.prisma.document.findMany({
      where: { AND: [{ id: { in: documentIds } }, buildReadableDocumentsWhere(actor, buildVisibilityContext(actor))] },
      select: { id: true },
    });
    const readableIds = new Set(readable.map((doc) => doc.id.toLowerCase()));
    const isReadable = (source: { documentId?: string | null }) =>
      !source.documentId || readableIds.has(source.documentId.toLowerCase());

    if (answer.citations.every(isReadable)) {
      return { ...answer, retrievedPassages: passages.filter(isReadable) };
    }
    this.logger.warn(`Withheld an answer quoting a document its reader can no longer open (request ${context.requestId})`);
    const safeParameters =
      answer.parameters && typeof answer.parameters === 'object'
        ? (() => {
            const { rollingSummary: _dropped, ...rest } = answer.parameters;
            return { ...rest, rollingSummaryUpdated: false };
          })()
        : answer.parameters;
    return {
      ...answer,
      content: REVOKED_SOURCES_MESSAGE[context.language],
      parameters: safeParameters,
      notEnoughEvidence: true,
      citations: [],
      retrievedPassages: [],
      trace: null,
      ...(answer.metrics
        ? {
            metrics: {
              ...answer.metrics,
              insufficientEvidence: true,
              chunksUsed: 0,
              citationsValid: 0,
            },
          }
        : {}),
    };
  }

  private resolveCandidateSpaceIds(
    requestedSpaceIds: readonly string[] | undefined,
    conversationSpaceId: string | null,
  ): string[] {
    if (requestedSpaceIds && requestedSpaceIds.length > 0) {
      return [...new Set(requestedSpaceIds.map((id) => id.trim().toLowerCase()).filter(Boolean))];
    }
    const convSpace = conversationSpaceId?.trim().toLowerCase();
    return convSpace ? [convSpace] : [];
  }

  private async loadActiveGroupIds(
    actor: AuthenticatedUser,
    ctx: VisibilityContext,
    scopedSchoolIds: readonly string[],
  ): Promise<string[]> {
    const allowedSchools = new Set(scopedSchoolIds.map((s) => s.trim().toLowerCase()));
    const assignmentGroups = [
      ...new Set(
        actor.assignments
          .filter(
            (a) =>
              ctx.all ||
              allowedSchools.size === 0 ||
              allowedSchools.has(a.schoolId?.trim().toLowerCase() ?? ''),
          )
          .map((a) => a.groupId?.trim().toLowerCase())
          .filter((g): g is string => Boolean(g)),
      ),
    ];
    if (!this.prisma) {
      return assignmentGroups.sort();
    }

    const filterSchoolIds =
      scopedSchoolIds.length > 0
        ? [...new Set(scopedSchoolIds.map((s) => s.trim().toLowerCase()))]
        : actor.schoolIds.map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (!ctx.all && filterSchoolIds.length === 0) {
      return [];
    }

    const rows = await this.prisma.group.findMany({
      where: {
        deletedAt: null,
        ...(ctx.all && scopedSchoolIds.length === 0 ? {} : { schoolId: { in: filterSchoolIds } }),
        OR: [
          { members: { some: { userId: actor.id } } },
          ...(assignmentGroups.length > 0 ? [{ id: { in: assignmentGroups } }] : []),
        ],
      },
      select: { id: true },
    });

    return [...new Set(rows.map((r) => r.id.trim().toLowerCase()))].sort();
  }

  private async loadAuthorizedPublishedSpaces(
    actor: AuthenticatedUser,
    ctx: VisibilityContext,
    candidateSpaceIds: readonly string[],
  ): Promise<Array<{ id: string; schoolId: string; language: string }>> {
    if (!this.prisma) {
      return [];
    }
    const readableDocsWhere = buildReadableDocumentsWhere(actor, ctx);
    const spaceVisibilityWhere = buildVisibleSpacesWhere(ctx);

    return this.prisma.space.findMany({
      where: {
        AND: [
          ACTIVE_SPACE,
          { id: { in: [...candidateSpaceIds] } },
          spaceVisibilityWhere,
          { documents: { some: readableDocsWhere } },
        ],
      },
      select: { id: true, schoolId: true, language: true },
      orderBy: { id: 'asc' },
    });
  }

  private async loadConversationHistoryContext(params: {
    conversationId: string;
    excludeMessageIds?: readonly string[];
    maxRecentTurns: number;
    explicitRollingSummary?: string | null;
  }): Promise<{ recentTurns: RagConversationTurn[]; rollingSummary: string | null }> {
    const explicit = params.explicitRollingSummary?.trim();
    const boundedExplicit =
      explicit && explicit.length > 0
        ? explicit.slice(0, MAX_ROLLING_SUMMARY_LENGTH).trim() || null
        : null;

    if (!this.prisma) {
      return { recentTurns: [], rollingSummary: boundedExplicit };
    }

    const limit = Math.min(MAX_RECENT_TURNS_CAP, Math.max(1, Math.trunc(params.maxRecentTurns)));
    const excluded = new Set((params.excludeMessageIds ?? []).map((id) => id.trim().toLowerCase()));

    const messages = await this.prisma.message.findMany({
      where: {
        conversationId: params.conversationId,
        deletedAt: null,
        role: { in: ['user', 'assistant'] },
      },
      select: { id: true, role: true, content: true, status: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });

    const completedTurns: RagConversationTurn[] = [];
    for (const msg of messages) {
      if (excluded.has(msg.id.trim().toLowerCase())) continue;
      if (msg.role !== 'user' && msg.role !== 'assistant') continue;
      if (msg.role === 'assistant' && !['done', 'completed'].includes(msg.status)) continue;
      const content = msg.content.trim().slice(0, MAX_TURN_CONTENT_LENGTH);
      if (!content) continue;
      completedTurns.push({ role: msg.role, content });
    }

    if (completedTurns.length <= limit) {
      return {
        recentTurns: completedTurns,
        rollingSummary: boundedExplicit,
      };
    }

    const splitIdx = completedTurns.length - limit;
    const olderTurns = completedTurns.slice(0, splitIdx);
    const recentTurns = completedTurns.slice(splitIdx);
    return {
      recentTurns,
      rollingSummary: boundedExplicit ?? condenseTurnsIntoSummary(olderTurns),
    };
  }

  private logFilterDecision(
    requestId: string,
    startedAtMs: number,
    info: {
      hasAccess: boolean;
      reason: string | null;
      accessFilterSha256: string;
      spaceCount: number;
      turnsCount: number;
      hasSummary: boolean;
      language: RagLanguage;
    },
  ): void {
    emitStructuredStageLog(this.logger, {
      stage: 'rag_access_filter',
      durationMs: Math.round(performance.now() - startedAtMs),
      result: info.hasAccess ? 'ok' : 'skipped',
      requestId: requestId || randomUUID(),
      message: info.hasAccess
        ? 'Built server-side RAG access filter'
        : 'User has no accessible published documents; skipping RAG retrieval',
      meta: {
        hasAccess: info.hasAccess,
        ...(info.reason ? { reason: info.reason } : {}),
        accessFilterSha256: info.accessFilterSha256,
        spaceCount: info.spaceCount,
        recentTurnsCount: info.turnsCount,
        hasRollingSummary: info.hasSummary,
        language: info.language,
      },
    });
  }
}
