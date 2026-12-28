/**
 * Conversation monitoring in the portal (#129). Mirrors `GET /conversations/monitoring`,
 * `GET /conversations/monitoring/{id}` and `GET /conversations/reports`.
 *
 * Privacy: admins see the metadata of every conversation of their scope, but the text only of reported
 * answers (and the question before each); the API never sends the other messages.
 */

export interface MonitoredUser {
  id: string;
  fullName: string;
  email: string;
}

export interface MonitoredPlace {
  id: string;
  name: string;
}

export interface MonitoredConversation {
  id: string;
  title: string;
  user: MonitoredUser;
  school: MonitoredPlace;
  space: MonitoredPlace;
  messageCount: number;
  reportCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface Paginated<T> {
  data: T[];
  total: number;
  page: number;
  limit: number;
  totalPages?: number;
}

export interface ConversationFilter {
  page: number;
  limit: number;
  schoolId?: string;
  /** Name or email contains this text. */
  user?: string;
  /** `YYYY-MM-DD`: activity on or after this day. */
  from?: string;
  /** `YYYY-MM-DD`: activity on or before this day (the whole day). */
  to?: string;
  reported?: boolean;
}

/** Zone of a citation on its page (chat contract, #119). */
export interface CitationZone {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A source of an answer (chat contract, #119). */
export interface MonitoredCitation {
  id: string;
  marker: number;
  documentId: string;
  versionId: string;
  documentName: string;
  versionNumber: number;
  pageOrImageId: string;
  excerpt: string;
  zone: CitationZone | null;
  available: boolean;
}

export interface MonitoredReport {
  id: string;
  reason: string;
  feedback: string | null;
  reporter: MonitoredUser;
  createdAt: string;
}

export interface ReportedAnswer {
  id: string;
  content: string;
  modelUsed: string;
  notEnoughEvidence: boolean;
  citations: MonitoredCitation[];
  question: { id: string; content: string; createdAt: string } | null;
  reports: MonitoredReport[];
  createdAt: string;
}

export interface MonitoredConversationDetail extends MonitoredConversation {
  reportedAnswers: ReportedAnswer[];
}

/** An item of `GET /conversations/reports`. */
export interface AnswerReport {
  id: string;
  messageId: string;
  userId: string;
  reason: string;
  feedback?: string | null;
  reporter?: MonitoredUser;
  conversationId?: string;
  conversationTitle?: string;
  schoolId?: string;
  messageContent?: string;
  createdAt: string;
}

export interface ReportFilter {
  page: number;
  limit: number;
  schoolId?: string;
  reason?: ReportReason;
}

import type { AppLocale } from '../../../core/i18n/i18n.types';

/** Report reasons accepted by the API (`report-answer.dto.ts`). */
export type ReportReason =
  | 'hallucination'
  | 'toxic'
  | 'incorrect_citation'
  | 'irrelevant'
  | 'incomplete'
  | 'other';

export const REPORT_REASON_OPTIONS: readonly { value: ReportReason; label: string }[] = [
  { value: 'hallucination', label: 'Made-up content' },
  { value: 'incorrect_citation', label: 'Wrong citation' },
  { value: 'incomplete', label: 'Incomplete' },
  { value: 'irrelevant', label: 'Off-topic' },
  { value: 'toxic', label: 'Inappropriate' },
  { value: 'other', label: 'Other' }
];

const REPORT_REASON_LABELS_FR: Readonly<Record<string, string>> = {
  hallucination: 'Contenu inventé',
  incorrect_citation: 'Citation incorrecte',
  incomplete: 'Incomplet',
  irrelevant: 'Hors sujet',
  toxic: 'Inapproprié',
  other: 'Autre'
};

export function reportReasonLabel(reason: string, locale: AppLocale = 'en'): string {
  if (locale === 'fr' && REPORT_REASON_LABELS_FR[reason]) {
    return REPORT_REASON_LABELS_FR[reason];
  }
  return REPORT_REASON_OPTIONS.find((o) => o.value === reason)?.label ?? reason;
}

/** `page_14` → "Page 14"; any other id (an image) is shown as it is. */
export function pageLabel(pageOrImageId: string): string {
  const match = /^page_(\d+)$/i.exec(pageOrImageId);
  return match ? `Page ${match[1]}` : pageOrImageId;
}
