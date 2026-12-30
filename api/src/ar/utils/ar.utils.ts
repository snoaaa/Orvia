import { AR_ANNOTATIONS_MAX, AR_MARKER_URI_PREFIX } from '../constants/ar.constants.js';

/** Marker overlay stored on a step: 2D/3D anchor coordinates and an optional short label. */
export interface ArMarkerOverlay {
  x?: number;
  y?: number;
  z?: number;
  rotation?: number;
  scale?: number;
  label?: string;
}

/** Annotation drawn on an intervention photo, in 0..1 screen coordinates. */
export interface ArPhotoAnnotation {
  x: number;
  y: number;
  label: string;
}

const MARKER_CODE_RE = /^[a-z0-9][a-z0-9-]{2,63}$/;

/**
 * Normalises a scanned marker payload to its marker code (#291+ AR).
 * Accepts a raw code, `orvia://ar/<code>`, `ORVIA://AR/<code>` or a trailing slash / query string.
 * Returns null when the payload is not a valid marker code.
 */
export function normalizeMarkerCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let value = raw.trim();
  if (!value) return null;
  if (value.toLowerCase().startsWith(AR_MARKER_URI_PREFIX)) {
    value = value.slice(AR_MARKER_URI_PREFIX.length);
  }
  value = value.split(/[?#]/, 1)[0] ?? '';
  value = value.replace(/\/+$/, '').trim().toLowerCase();
  return MARKER_CODE_RE.test(value) ? value : null;
}

/** Deep-link / QR payload for a marker code. */
export function buildMarkerUri(code: string): string {
  return `${AR_MARKER_URI_PREFIX}${code}`;
}

/** Generates a random marker code (12 lowercase hex characters prefixed with `ar-`). */
export function generateMarkerCode(): string {
  const hex = Array.from({ length: 10 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
  return `ar-${hex}`;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Sanitises a step marker object: keeps only finite coordinates (x, y, z, rotation, scale) and a short label.
 * Returns null when nothing usable remains.
 */
export function sanitizeMarkerOverlay(input: unknown): ArMarkerOverlay | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const source = input as Record<string, unknown>;
  const out: ArMarkerOverlay = {};
  const x = finiteNumber(source.x);
  const y = finiteNumber(source.y);
  const z = finiteNumber(source.z);
  const rotation = finiteNumber(source.rotation);
  const scale = finiteNumber(source.scale);
  if (x !== undefined) out.x = x;
  if (y !== undefined) out.y = y;
  if (z !== undefined) out.z = z;
  if (rotation !== undefined) out.rotation = rotation;
  if (scale !== undefined && scale > 0) out.scale = scale;
  if (typeof source.label === 'string') {
    const label = source.label.trim().slice(0, 80);
    if (label) out.label = label;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function clamp01(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.min(1, Math.max(0, value));
}

/**
 * Sanitises photo annotations (`[{ x, y, label }]`): coordinates clamped to 0..1, labels trimmed to 120 chars,
 * at most AR_ANNOTATIONS_MAX entries. Invalid entries are dropped. Returns null when the input is not an array.
 */
export function sanitizePhotoAnnotations(input: unknown): ArPhotoAnnotation[] | null {
  if (!Array.isArray(input)) return null;
  const out: ArPhotoAnnotation[] = [];
  for (const item of input) {
    if (out.length >= AR_ANNOTATIONS_MAX) break;
    if (!item || typeof item !== 'object') continue;
    const source = item as Record<string, unknown>;
    const x = clamp01(source.x);
    const y = clamp01(source.y);
    if (x === null || y === null) continue;
    const label = typeof source.label === 'string' ? source.label.trim().slice(0, 120) : '';
    out.push({ x, y, label });
  }
  return out;
}

/** Parses the `annotations` multipart text field (JSON) into a value; malformed JSON gives an invalid marker. */
export function parseJsonField(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  const text = raw.trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return NOT_JSON;
  }
}

/** Sentinel returned by parseJsonField for malformed JSON (never a valid annotation or marker value). */
export const NOT_JSON = Symbol('ar.not-json');
