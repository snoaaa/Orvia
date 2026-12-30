/** AR assistance constants (spec §8). */

export const AR_FICHE_STATUSES = ['draft', 'published'] as const;
export type ArFicheStatus = (typeof AR_FICHE_STATUSES)[number];

export const AR_INTERVENTION_STATUSES = ['in_progress', 'completed', 'aborted'] as const;
export type ArInterventionStatus = (typeof AR_INTERVENTION_STATUSES)[number];

/** QR / deep-link payload of a fiche marker: `orvia://ar/<markerCode>`. */
export const AR_MARKER_URI_PREFIX = 'orvia://ar/';

/** Limits. */
export const AR_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
export const AR_STEPS_MAX = 50;
export const AR_ANNOTATIONS_MAX = 100;
export const AR_EVIDENCE_PASSAGES_MAX = 3;
export const AR_RECOGNITION_MAX_CANDIDATES = 40;

/** DI token of the markerless object recogniser (overridable in tests). */
export const AR_RECOGNIZER = 'AR_RECOGNIZER';
