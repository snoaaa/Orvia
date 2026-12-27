/** Corpus search of the web portal (#282). Mirrors `GET /search` (#281). */

import type { DocumentType } from '../../space-documents/models/document.model';
import type { SpaceLanguage } from '../../spaces/models/space.model';

/** Same limits as the API. */
export const SEARCH_MIN_LENGTH = 2;
export const SEARCH_MAX_LENGTH = 200;

export interface SearchPassage {
  versionId: string;
  pageNumber: number;
  pageOrImageId: string;
  sectionTitle: string | null;
  excerpt: string;
}

export interface SearchResult {
  documentId: string;
  title: string;
  spaceId: string;
  spaceName: string;
  schoolName: string;
  versionId: string;
  mimeType: string;
  createdAt: string;
  /** Passages found in the document; `passages` holds the best ones. */
  passageCount: number;
  /** Empty when only the title or the tags match. */
  passages: SearchPassage[];
}

export interface PaginatedSearchResults {
  data: SearchResult[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface SearchQuery {
  q: string;
  spaceId: string;
  type: DocumentType | '';
  language: SpaceLanguage | '';
  /** Days (YYYY-MM-DD) the document was added, both included. */
  from: string;
  to: string;
  page: number;
}
