import { I18nService } from '../../core/i18n/i18n.service';
import type { AccessTargetType } from '../document-access/models/document-access.model';
import { jobStatusOption, processingStepLabel } from '../processing/models/processing.model';
import { documentTypeLabel, documentTypeOf } from '../space-documents/models/document.model';
import { spaceLanguageLabel } from '../spaces/models/space.model';

const DOC_STATUS_EN: Readonly<Record<string, string>> = {
  pending: 'Pending',
  ocr: 'OCR',
  segmentation: 'Segmentation',
  indexing: 'Indexing',
  available: 'Available',
  error: 'Error'
};

const DOC_STATUS_FR: Readonly<Record<string, string>> = {
  pending: 'En attente',
  ocr: 'OCR',
  segmentation: 'Segmentation',
  indexing: 'Indexation',
  available: 'Disponible',
  error: 'Erreur'
};

const DOC_TYPE_FR: Readonly<Record<string, string>> = {
  pdf: 'PDF',
  image: 'Image',
  word: 'Word',
  presentation: 'Présentation',
  spreadsheet: 'Tableur',
  text: 'Texte'
};

const JOB_STATUS_FR: Readonly<Record<string, string>> = {
  pending: 'En attente',
  in_progress: 'En cours',
  completed: 'Terminé',
  failed: 'Échec'
};

const STEP_LABELS_FR: Readonly<Record<string, string>> = {
  ocr: 'OCR',
  segmentation: 'Segmentation',
  indexing: 'Indexation',
  text_chunking: 'Découpage du texte',
  embedding: 'Vectorisation'
};

const TARGET_TYPE_EN: Readonly<Record<AccessTargetType, string>> = {
  school: 'School',
  role: 'Role',
  class: 'Class',
  group: 'Group',
  user: 'User'
};

const TARGET_TYPE_FR: Readonly<Record<AccessTargetType, string>> = {
  school: 'École',
  role: 'Rôle',
  class: 'Classe',
  group: 'Groupe',
  user: 'Utilisateur'
};

const UNKNOWN_TARGET_FR: Readonly<Record<AccessTargetType, string>> = {
  school: 'école inconnue',
  role: 'rôle inconnu',
  class: 'classe inconnue',
  group: 'groupe inconnu',
  user: 'utilisateur inconnu'
};

/** Localized label for a space's language code ('en' | 'fr'). */
export function localizedSpaceLanguage(i18n: I18nService, language: string): string {
  if (language === 'en') return i18n.t('spaces.langEnglish');
  if (language === 'fr') return i18n.t('spaces.langFrench');
  return spaceLanguageLabel(language);
}

/** Localized label for a space's privacy level. */
export function localizedSpacePrivacy(i18n: I18nService, privacy: string): string {
  switch (privacy) {
    case 'public':
      return i18n.t('spaces.privacyPublic');
    case 'restricted':
      return i18n.t('spaces.privacyRestricted');
    case 'private':
      return i18n.t('spaces.privacyPrivate');
    default:
      return privacy;
  }
}

/** Localized label for a document/version pipeline status. */
export function localizedDocStatus(i18n: I18nService, status: string | null | undefined): string {
  if (!status) return '';
  const map = i18n.locale() === 'fr' ? DOC_STATUS_FR : DOC_STATUS_EN;
  return map[status] ?? status;
}

/** Localized label for a DocumentType filter option value. */
export function localizedDocTypeByValue(i18n: I18nService, type: string, fallback: string): string {
  if (i18n.locale() !== 'fr') return fallback;
  return DOC_TYPE_FR[type] ?? fallback;
}

/** Localized label for a document MIME type. */
export function localizedDocType(i18n: I18nService, mimeType: string | null | undefined): string {
  const type = documentTypeOf(mimeType);
  if (!type) return documentTypeLabel(mimeType);
  return localizedDocTypeByValue(i18n, type, documentTypeLabel(mimeType));
}

/** Localized label & badge class for a processing step run status. */
export function localizedJobStatus(
  i18n: I18nService,
  status: string
): { label: string; badgeClass: string } {
  const base = jobStatusOption(status);
  if (i18n.locale() !== 'fr') return base;
  return { ...base, label: JOB_STATUS_FR[status] ?? base.label };
}

/** Localized label for a processing step key. */
export function localizedProcessingStep(i18n: I18nService, step: string): string {
  if (i18n.locale() !== 'fr') return processingStepLabel(step);
  return STEP_LABELS_FR[step.toLowerCase()] ?? processingStepLabel(step);
}

/** Localized label for an access rule target type. */
export function localizedAccessTargetType(i18n: I18nService, type: AccessTargetType): string {
  const map = i18n.locale() === 'fr' ? TARGET_TYPE_FR : TARGET_TYPE_EN;
  return map[type] ?? type;
}

/** Localized display name for an access rule target. */
export function localizedRuleLabel(
  i18n: I18nService,
  targetName: string | null,
  type: AccessTargetType
): string {
  if (targetName) return targetName;
  const label = localizedAccessTargetType(i18n, type).toLowerCase();
  return i18n.locale() === 'fr' ? UNKNOWN_TARGET_FR[type] : `Unknown ${label}`;
}

const FAILURE_FR: Readonly<Record<string, string>> = {
  RAG_PDF_ENCRYPTED: 'Ce PDF est protégé par un mot de passe.',
  RAG_PDF_CORRUPTED: 'Ce PDF est endommagé et ne peut pas être ouvert.',
  RAG_DOCUMENT_CORRUPTED: 'Ce document est endommagé et ne peut pas être ouvert.',
  RAG_IMAGE_CORRUPTED: 'Cette image est endommagée et ne peut pas être ouverte.',
  RAG_CHECKSUM_MISMATCH: 'Le fichier enregistré est différent du fichier envoyé.',
  RAG_NO_EXTRACTABLE_TEXT: 'Aucun texte n’a pu être lu dans ce fichier.',
  RAG_EMPTY_DOCUMENT: 'Ce document est vide.',
  RAG_UNSUPPORTED_DOCUMENT_FORMAT: 'Ce type de fichier ne peut pas être traité.',
  RAG_DOCUMENT_SIZE_INVALID: 'Ce fichier est vide ou trop volumineux.',
  RAG_MALWARE_DETECTED: 'Ce fichier a été refusé, car il peut contenir un virus.',
  RAG_OBJECT_NOT_FOUND: 'Le fichier est introuvable sur le serveur.',
  RAG_INDEXING_TIMEOUT: 'L’indexation a pris trop de temps.'
};

/**
 * Why a document failed. The indexing service explains it in English after a code ("[RAG_PDF_ENCRYPTED] ..."): in
 * French the code gives the sentence, and stays visible for the support. A reason without a code is kept as it is.
 */
export function localizedFailureReason(i18n: I18nService, reason: string | null | undefined): string | null {
  const code = reason?.match(/\bRAG_[A-Z0-9_]+\b/)?.[0];
  if (!reason || !code || i18n.locale() !== 'fr') return reason || null;
  return `${FAILURE_FR[code] ?? 'Le traitement s’est arrêté à cause d’un problème technique.'} (${code})`;
}
