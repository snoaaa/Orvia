/**
 * Pure rules of the mobile AR assistance mode (spec §8.1), unit-tested in
 * mobile/scripts/ar-helpers.test.cjs.
 */

export const AR_MARKER_URI_PREFIX = "orvia://ar/";

export interface ArMarkerOverlay {
  x?: number | null;
  y?: number | null;
  z?: number | null;
  rotation?: number | null;
  scale?: number | null;
  label?: string | null;
}

export interface ArStep {
  id: string;
  position: number;
  title: string;
  instruction: string;
  warning: string | null;
  marker: ArMarkerOverlay | null;
  evidenceQuery: string | null;
  evidenceDocumentId: string | null;
  evidenceVersionId: string | null;
  evidencePageOrImageId: string | null;
}

export interface ArFicheSummary {
  id: string;
  spaceId: string;
  spaceName: string;
  schoolId: string;
  schoolName: string;
  title: string;
  description: string;
  status: string;
  markerCode: string;
  markerUri: string;
  referenceImageUrl: string | null;
  stepCount: number;
  updatedAt: string;
}

export interface ArFiche extends ArFicheSummary {
  steps: ArStep[];
}

export interface ArOverlayMarker {
  stepId: string;
  stepIndex: number;
  /** 0..1 coordinates in the camera view. */
  x: number;
  y: number;
  label: string;
  title: string;
  /** True when the step carries its own marker (otherwise the position is a default placement). */
  hasMarker: boolean;
}

export interface ArPhotoAnnotation {
  x: number;
  y: number;
  label: string;
}

const MARKER_CODE_RE = /^[a-z0-9][a-z0-9-]{2,63}$/;

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/**
 * Normalises the payload of a scanned QR code to the marker code sent to the API.
 * Accepts a raw code or `orvia://ar/<code>` (case-insensitive, optional trailing slash / query).
 */
export function parseArMarkerPayload(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  let value = raw.trim();
  if (!value) return null;
  if (value.toLowerCase().startsWith(AR_MARKER_URI_PREFIX)) {
    value = value.slice(AR_MARKER_URI_PREFIX.length);
  }
  const beforeQuery = value.split(/[?#]/, 1)[0] ?? "";
  value = beforeQuery.replace(/\/+$/, "").trim().toLowerCase();
  return MARKER_CODE_RE.test(value) ? value : null;
}

/**
 * Positions of the step markers drawn over the camera preview: the authored marker coordinates when the step
 * has them (clamped to the screen), otherwise a readable default vertical column.
 */
export function buildArOverlayMarkers(steps: readonly ArStep[]): ArOverlayMarker[] {
  return steps.map((step, index) => {
    const hasMarker =
      typeof step.marker?.x === "number" &&
      Number.isFinite(step.marker.x) &&
      typeof step.marker?.y === "number" &&
      Number.isFinite(step.marker.y);
    const x = hasMarker ? clamp01(step.marker!.x as number) : 0.5;
    const y = hasMarker ? clamp01(step.marker!.y as number) : clamp01(0.3 + (index % 5) * 0.1);
    const label =
      (step.marker?.label ?? "").trim() ||
      step.title.trim().slice(0, 40) ||
      `#${index + 1}`;
    return {
      stepId: step.id,
      stepIndex: index,
      x,
      y,
      label,
      title: step.title,
      hasMarker,
    };
  });
}

/** Annotations saved with an annotated intervention photo: one labelled point per step marker. */
export function buildArPhotoAnnotations(steps: readonly ArStep[]): ArPhotoAnnotation[] {
  return buildArOverlayMarkers(steps).map((marker) => ({
    x: marker.x,
    y: marker.y,
    label: `${marker.stepIndex + 1}. ${marker.label}`.slice(0, 120),
  }));
}

/** CSS-like percentage string for a 0..1 coordinate (React Native absolute positioning). */
export function toPercent(value: number): string {
  return `${(clamp01(Number.isFinite(value) ? value : 0) * 100).toFixed(2)}%`;
}

/** Replaces a `{token}` in a translated AR string. */
export function fillArTemplate(template: string, params: Readonly<Record<string, string | number>>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    params[key] !== undefined ? String(params[key]) : match,
  );
}
