import { describe, expect, it } from 'vitest';
import {
  NOT_JSON,
  buildMarkerUri,
  generateMarkerCode,
  normalizeMarkerCode,
  parseJsonField,
  sanitizeMarkerOverlay,
  sanitizePhotoAnnotations,
} from './ar.utils.js';

describe('AR utilities', () => {
  describe('marker codes', () => {
    it('accepts a raw code and a deep link', () => {
      expect(normalizeMarkerCode('ar-3f9a1c2b4d')).toBe('ar-3f9a1c2b4d');
      expect(normalizeMarkerCode('  AR-3F9A1C2B4D  ')).toBe('ar-3f9a1c2b4d');
      expect(normalizeMarkerCode('orvia://ar/ar-3f9a1c2b4d')).toBe('ar-3f9a1c2b4d');
      expect(normalizeMarkerCode('ORVIA://AR/ar-3f9a1c2b4d/')).toBe('ar-3f9a1c2b4d');
      expect(normalizeMarkerCode('orvia://ar/ar-3f9a1c2b4d?x=1#y')).toBe('ar-3f9a1c2b4d');
    });

    it('rejects invalid payloads', () => {
      expect(normalizeMarkerCode('')).toBeNull();
      expect(normalizeMarkerCode('   ')).toBeNull();
      expect(normalizeMarkerCode(null)).toBeNull();
      expect(normalizeMarkerCode(42)).toBeNull();
      expect(normalizeMarkerCode('ab')).toBeNull();
      expect(normalizeMarkerCode('ar')).toBeNull();
      expect(normalizeMarkerCode('../ar-3f9a1c2b4d')).toBeNull();
      expect(normalizeMarkerCode('ar 3f9a1c2b4d')).toBeNull();
    });

    it('builds the deep link and generates codes', () => {
      expect(buildMarkerUri('ar-3f9a1c2b4d')).toBe('orvia://ar/ar-3f9a1c2b4d');
      const code = generateMarkerCode();
      expect(code).toMatch(/^ar-[0-9a-f]{10}$/);
      expect(normalizeMarkerCode(code)).toBe(code);
    });
  });

  describe('sanitizeMarkerOverlay', () => {
    it('keeps finite coordinates and a short label', () => {
      expect(sanitizeMarkerOverlay({ x: 0.5, y: 0.25, z: 1.2, rotation: 45, scale: 2, label: ' Pump ' })).toEqual({
        x: 0.5,
        y: 0.25,
        z: 1.2,
        rotation: 45,
        scale: 2,
        label: 'Pump',
      });
    });

    it('drops invalid numbers, non-positive scales and long labels', () => {
      expect(sanitizeMarkerOverlay({ x: Number.NaN, y: Infinity, scale: 0, label: 'x'.repeat(200) })).toEqual({
        label: 'x'.repeat(80),
      });
    });

    it('returns null when nothing usable remains', () => {
      expect(sanitizeMarkerOverlay(null)).toBeNull();
      expect(sanitizeMarkerOverlay([])).toBeNull();
      expect(sanitizeMarkerOverlay({})).toBeNull();
      expect(sanitizeMarkerOverlay({ x: 'left', label: '   ' })).toBeNull();
    });
  });

  describe('sanitizePhotoAnnotations', () => {
    it('clamps coordinates and trims labels', () => {
      expect(
        sanitizePhotoAnnotations([
          { x: 1.5, y: -0.5, label: '  Step 1  ' },
          { x: 0.25, y: 0.75 },
        ]),
      ).toEqual([
        { x: 1, y: 0, label: 'Step 1' },
        { x: 0.25, y: 0.75, label: '' },
      ]);
    });

    it('drops invalid entries and non-array inputs', () => {
      expect(sanitizePhotoAnnotations(null)).toBeNull();
      expect(sanitizePhotoAnnotations({ x: 1 })).toBeNull();
      expect(sanitizePhotoAnnotations([{ x: 'a', y: 0 }, { x: 0.2, y: 0.3, label: 'a'.repeat(200) }])).toEqual([
        { x: 0.2, y: 0.3, label: 'a'.repeat(120) },
      ]);
    });

    it('caps the number of annotations', () => {
      const many = Array.from({ length: 250 }, (_, i) => ({ x: 0, y: 0, label: `s${i}` }));
      const result = sanitizePhotoAnnotations(many);
      expect(result).toHaveLength(100);
    });
  });

  describe('parseJsonField', () => {
    it('parses JSON text and flags malformed text', () => {
      expect(parseJsonField('[{"x":0.5,"y":0.5,"label":"a"}]')).toEqual([{ x: 0.5, y: 0.5, label: 'a' }]);
      expect(parseJsonField('')).toBeUndefined();
      expect(parseJsonField('not json')).toBe(NOT_JSON);
      expect(parseJsonField(undefined)).toBeUndefined();
      expect(parseJsonField([{ x: 1 }])).toEqual([{ x: 1 }]);
    });
  });
});
