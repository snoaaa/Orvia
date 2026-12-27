import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { getRequestId, sanitizeRequestId } from '../../common/observability/index.js';
import { PrismaService } from '../../database/prisma.service.js';
import { ACTIVE_DOCUMENT } from '../../documents/utils/active-space.util.js';
import { AVAILABLE_STATUS, typeWhere } from '../../documents/utils/document-filters.util.js';
import { visibleDocumentsWhere } from '../../documents/utils/document-visibility.util.js';
import {
  RAG_SERVICE,
  RagAccessFilterService,
  SEARCH_MAX_DOCUMENTS,
  SEARCH_MAX_HITS,
  type RagSearchHit,
  type RagService,
} from '../../rag-client/index.js';
import type { SearchQueryDto } from '../dto/search-query.dto.js';
import { PaginatedSearchResultsEntity, SearchPassageEntity, SearchResultEntity } from '../entities/search-results.entity.js';

const MAX_PASSAGES_PER_DOCUMENT = 5;
const MAX_TITLE_MATCHES = 50;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Corpus search (#281, §4.4): passages by words and meaning from the RAG search, plus the documents whose title or
 * tags hold the words, grouped by document.
 *
 * The rules of the document list decide what is searched, then what is shown: the ids of the documents the caller may
 * read go to the search with their access filter, and every hit is checked again in the database, because the index
 * follows a change of rule or a deletion a few seconds later.
 */
@Injectable()
export class SearchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly accessFilters: RagAccessFilterService,
    @Inject(RAG_SERVICE) private readonly rag: RagService,
  ) {}

  async search(actor: AuthenticatedUser, query: SearchQueryDto): Promise<PaginatedSearchResultsEntity> {
    if (query.from && query.to && query.from > query.to) {
      throw new BadRequestException('from must not be after to');
    }
    const page = query.page ?? 1;
    const limit = query.limit ?? 10;
    const version: Prisma.DocumentVersionWhereInput = {
      status: AVAILABLE_STATUS,
      ...(query.type ? typeWhere(query.type) : {}),
    };
    const readable = this.readableWhere(actor, query, version);

    const hits = await this.findHits(actor, query, readable);
    const titleMatches = await this.prisma.document.findMany({
      where: { AND: [readable, this.titleWhere(query)] },
      select: { id: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: MAX_TITLE_MATCHES,
    });

    const documents = await this.prisma.document.findMany({
      where: { AND: [readable, { id: { in: [...hits.map((hit) => hit.documentId), ...titleMatches.map((d) => d.id)] } }] },
      select: {
        id: true,
        title: true,
        createdAt: true,
        space: { select: { id: true, name: true, school: { select: { name: true } } } },
        versions: { where: version, orderBy: { versionNo: 'desc' }, select: { id: true, mimeType: true } },
      },
    });
    const byId = new Map(documents.map((doc) => [doc.id.toLowerCase(), doc]));

    const passages = new Map<string, RagSearchHit[]>();
    for (const hit of hits) {
      const id = hit.documentId.toLowerCase();
      // Only what the caller can open now: the document, and the version the passage was read in.
      if (!byId.get(id)?.versions.some((v) => v.id.toLowerCase() === hit.versionId.toLowerCase())) continue;
      passages.set(id, [...(passages.get(id) ?? []), hit]);
    }

    const order = [...new Set([...passages.keys(), ...titleMatches.map((doc) => doc.id.toLowerCase())])];
    const results = order.flatMap((id) => {
      const doc = byId.get(id);
      if (!doc || doc.versions.length === 0) return [];
      const found = passages.get(id) ?? [];
      const opened = doc.versions.find((v) => v.id.toLowerCase() === found[0]?.versionId.toLowerCase()) ?? doc.versions[0];
      return new SearchResultEntity({
        documentId: doc.id,
        title: doc.title,
        spaceId: doc.space.id,
        spaceName: doc.space.name,
        schoolName: doc.space.school.name,
        versionId: opened.id,
        mimeType: opened.mimeType,
        createdAt: doc.createdAt,
        passageCount: found.length,
        passages: found.slice(0, MAX_PASSAGES_PER_DOCUMENT).map(
          (hit) =>
            new SearchPassageEntity({
              versionId: hit.versionId,
              pageNumber: hit.pageNumber,
              pageOrImageId: hit.pageOrImageId,
              sectionTitle: hit.sectionTitle ?? null,
              excerpt: hit.excerpt,
              zone: hit.zone ?? null,
            }),
        ),
      });
    });

    return new PaginatedSearchResultsEntity({
      data: results.slice((page - 1) * limit, page * limit),
      total: results.length,
      page,
      limit,
      totalPages: Math.ceil(results.length / limit),
    });
  }

  /** The documents the caller may open that match the space, type and date filters. */
  private readableWhere(
    actor: AuthenticatedUser,
    query: SearchQueryDto,
    version: Prisma.DocumentVersionWhereInput,
  ): Prisma.DocumentWhereInput {
    const visible = visibleDocumentsWhere(actor);
    const createdAt: Prisma.DateTimeFilter = {
      ...(query.from ? { gte: new Date(query.from) } : {}),
      ...(query.to ? { lt: new Date(new Date(query.to).getTime() + DAY_MS) } : {}),
    };
    return {
      AND: [
        { ...ACTIVE_DOCUMENT, versions: { some: version } },
        ...(visible ? [visible] : []),
        ...(query.spaceId ? [{ spaceId: query.spaceId }] : []),
        ...(query.from || query.to ? [{ createdAt }] : []),
      ],
    };
  }

  /** Every word in the title or the tags. A document has no language of its own: its space gives it. */
  private titleWhere(query: SearchQueryDto): Prisma.DocumentWhereInput {
    const words = query.q.trim().split(/\s+/).filter(Boolean);
    return {
      AND: [
        ...(query.language ? [{ space: { language: query.language } }] : []),
        ...words.map((word) => ({ OR: [{ title: { contains: word } }, { tags: { contains: word } }] })),
      ],
    };
  }

  private async findHits(
    actor: AuthenticatedUser,
    query: SearchQueryDto,
    readable: Prisma.DocumentWhereInput,
  ): Promise<RagSearchHit[]> {
    const documents = await this.prisma.document.findMany({
      where: readable,
      select: { id: true, space: { select: { schoolId: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: SEARCH_MAX_DOCUMENTS + 1,
    });
    if (documents.length === 0) return [];

    // Above the limit, the access filter alone bounds a search without filters; a filtered one looks in the newest.
    const filtered = Boolean(query.type || query.from || query.to);
    const tooMany = documents.length > SEARCH_MAX_DOCUMENTS;
    const schoolIds = tooMany ? actor.schoolIds : documents.map((doc) => doc.space.schoolId);
    const response = await this.rag.search({
      requestId: sanitizeRequestId(getRequestId()),
      query: query.q,
      accessFilter: await this.accessFilters.buildSearchAccessFilter(actor, schoolIds),
      spaceIds: query.spaceId ? [query.spaceId.toLowerCase()] : [],
      documentIds:
        tooMany && !filtered ? [] : documents.slice(0, SEARCH_MAX_DOCUMENTS).map((doc) => doc.id.toLowerCase()),
      languages: query.language ? [query.language] : [],
      language: query.language ?? 'fr',
      topK: SEARCH_MAX_HITS,
      // Rewriting the query calls a paid model, which only the chat budget covers.
      expandQuery: false,
    });
    return response.hits;
  }
}
