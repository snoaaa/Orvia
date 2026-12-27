import type { CitationZone } from "./document";

export type SearchDocumentType =
  | "pdf"
  | "image"
  | "word"
  | "presentation"
  | "spreadsheet"
  | "text";

export type SearchLanguage = "fr" | "en";

/** How recently a document was added. */
export type SearchPeriod = "week" | "month" | "year";

export interface SearchFilters {
  spaceId: string | null;
  type: SearchDocumentType | null;
  language: SearchLanguage | null;
  period: SearchPeriod | null;
}

export interface SearchQuery extends SearchFilters {
  q: string;
}

/** A passage found in a document (`GET /search`, #281). */
export interface SearchPassage {
  versionId: string;
  pageNumber: number;
  pageOrImageId: string;
  sectionTitle: string | null;
  excerpt: string;
  zone: CitationZone | null;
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

export type SearchErrorKind =
  | "unauthenticated"
  | "forbidden"
  | "offline"
  | "tooMany"
  | "unavailable"
  | "generic";
