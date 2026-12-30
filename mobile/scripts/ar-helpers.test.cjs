"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  buildArOverlayMarkers,
  buildArPhotoAnnotations,
  fillArTemplate,
  parseArMarkerPayload,
  toPercent,
} = require("../src/utils/ar-helpers.ts");

const step = (overrides = {}) => ({
  id: "step-1",
  position: 0,
  title: "Switch off the power",
  instruction: "Press the red button.",
  warning: null,
  marker: null,
  evidenceQuery: null,
  evidenceDocumentId: null,
  evidenceVersionId: null,
  evidencePageOrImageId: null,
  ...overrides,
});

describe("AR marker payload parsing", () => {
  it("accepts raw codes and deep links", () => {
    assert.equal(parseArMarkerPayload("ar-3f9a1c2b4d"), "ar-3f9a1c2b4d");
    assert.equal(parseArMarkerPayload(" AR-3F9A1C2B4D "), "ar-3f9a1c2b4d");
    assert.equal(parseArMarkerPayload("orvia://ar/ar-3f9a1c2b4d"), "ar-3f9a1c2b4d");
    assert.equal(parseArMarkerPayload("ORVIA://AR/ar-3f9a1c2b4d/"), "ar-3f9a1c2b4d");
    assert.equal(parseArMarkerPayload("orvia://ar/ar-3f9a1c2b4d?src=camera#top"), "ar-3f9a1c2b4d");
  });

  it("rejects payloads that are not Orvia markers", () => {
    assert.equal(parseArMarkerPayload(""), null);
    assert.equal(parseArMarkerPayload("   "), null);
    assert.equal(parseArMarkerPayload(null), null);
    assert.equal(parseArMarkerPayload(undefined), null);
    assert.equal(parseArMarkerPayload("https://example.com/ar-3f9a1c2b4d"), null);
    assert.equal(parseArMarkerPayload("ab"), null);
    assert.equal(parseArMarkerPayload("ar"), null);
    assert.equal(parseArMarkerPayload("../ar-3f9a1c2b4d"), null);
    assert.equal(parseArMarkerPayload("ar 3f9a1c2b4d"), null);
  });
});

describe("AR overlay markers", () => {
  it("uses authored coordinates, clamped to the screen", () => {
    const markers = buildArOverlayMarkers([
      step({ id: "a", marker: { x: 0.25, y: 0.75, label: "Power switch" } }),
      step({ id: "b", marker: { x: 1.4, y: -0.2 } }),
    ]);
    assert.deepEqual(markers[0], {
      stepId: "a",
      stepIndex: 0,
      x: 0.25,
      y: 0.75,
      label: "Power switch",
      title: "Switch off the power",
      hasMarker: true,
    });
    assert.equal(markers[1].x, 1);
    assert.equal(markers[1].y, 0);
    assert.equal(markers[1].label, "Switch off the power");
    assert.equal(markers[1].hasMarker, true);
  });

  it("places steps without a usable marker in a default column", () => {
    const markers = buildArOverlayMarkers([
      step({ id: "a" }),
      step({ id: "b", title: "Check the seal" }),
      step({ id: "c", marker: { label: "Only a label" } }),
    ]);
    assert.equal(markers.length, 3);
    for (const marker of markers) {
      assert.equal(marker.hasMarker, false);
      assert.equal(marker.x, 0.5);
      assert.ok(marker.y >= 0 && marker.y <= 1);
    }
    assert.equal(markers[1].label, "Check the seal");
    assert.equal(markers[2].label, "Only a label");
  });

  it("handles an empty step list", () => {
    assert.deepEqual(buildArOverlayMarkers([]), []);
  });
});

describe("AR photo annotations", () => {
  it("creates one labelled annotation per step, based on the overlay markers", () => {
    const annotations = buildArPhotoAnnotations([
      step({ id: "a", marker: { x: 0.2, y: 0.3, label: "Power switch" } }),
      step({ id: "b", title: "Check the seal" }),
    ]);
    assert.deepEqual(annotations, [
      { x: 0.2, y: 0.3, label: "1. Power switch" },
      { x: 0.5, y: 0.4, label: "2. Check the seal" },
    ]);
  });

  it("keeps labels under the API limit of 120 characters", () => {
    const annotations = buildArPhotoAnnotations([step({ title: "x".repeat(150) })]);
    assert.equal(annotations[0].label.length <= 120, true);
  });
});

describe("AR template helpers", () => {
  it("formats a 0..1 coordinate as a percentage", () => {
    assert.equal(toPercent(0), "0.00%");
    assert.equal(toPercent(0.25), "25.00%");
    assert.equal(toPercent(1.4), "100.00%");
    assert.equal(toPercent(Number.NaN), "0.00%");
  });

  it("fills {tokens} of translated strings", () => {
    assert.equal(fillArTemplate("Step {n}: {title}", { n: 2, title: "Switch off" }), "Step 2: Switch off");
    assert.equal(fillArTemplate("Step {n} / {total}", { n: 1 }), "Step 1 / {total}");
  });
});
