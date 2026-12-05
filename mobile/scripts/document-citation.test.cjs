"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  clampPage,
  detectDocumentSourceKind,
  detectViewableMimeFromBytes,
  extensionForMime,
  isKnownNonViewableBytes,
  parseCitationZone,
  parsePageNumber,
  sniffPdfFromBase64,
  sniffPdfFromBytes,
  uint8ArrayToBase64,
} = require("../src/utils/document-citation.ts");

function asciiBytes(text) {
  return Uint8Array.from(text, (ch) => ch.charCodeAt(0));
}

describe("parseCitationZone", () => {
  it("accepts valid fractional objects and JSON strings", () => {
    assert.deepEqual(
      parseCitationZone({ x: 0.1, y: 0.25, width: 0.5, height: 0.2 }),
      { x: 0.1, y: 0.25, width: 0.5, height: 0.2 },
    );
    assert.deepEqual(
      parseCitationZone('{"x":0.1,"y":0.9,"width":0.9,"height":0.1}'),
      { x: 0.1, y: 0.9, width: 0.9, height: 0.1 },
    );
    assert.deepEqual(
      parseCitationZone('{"x":0,"y":0,"width":1,"height":1}'),
      { x: 0, y: 0, width: 1, height: 1 },
    );
  });

  it("rejects invalid JSON, zero dimensions, out-of-bounds, and non-objects", () => {
    assert.equal(parseCitationZone(null), null);
    assert.equal(parseCitationZone(""), null);
    assert.equal(parseCitationZone("{"), null);
    assert.equal(parseCitationZone("[0.1,0.1,0.5,0.5]"), null);
    assert.equal(parseCitationZone({ x: 0.1, y: 0.1, width: 0, height: 0.2 }), null);
    assert.equal(parseCitationZone({ x: 0.1, y: 0.1, width: 0.2, height: 0 }), null);
    assert.equal(parseCitationZone({ x: -0.01, y: 0.1, width: 0.2, height: 0.2 }), null);
    assert.equal(parseCitationZone({ x: 0.8, y: 0.1, width: 0.3, height: 0.2 }), null);
    assert.equal(parseCitationZone({ x: 0.1, y: 0.8, width: 0.2, height: 0.3 }), null);
    assert.equal(
      parseCitationZone({ x: Number.NaN, y: 0.1, width: 0.2, height: 0.2 }),
      null,
    );
  });
});

describe("parsePageNumber", () => {
  it("parses explicit page and pageOrImageId patterns", () => {
    assert.equal(parsePageNumber("14", "page_3"), 14);
    assert.equal(parsePageNumber(undefined, "page_14"), 14);
    assert.equal(parsePageNumber(undefined, "page-7"), 7);
    assert.equal(parsePageNumber(undefined, "PAGE_9"), 9);
    assert.equal(parsePageNumber(undefined, "5"), 5);
  });

  it("falls back safely to page 1 on non-page identifiers or invalid numbers", () => {
    assert.equal(parsePageNumber(undefined, "img_2"), 1);
    assert.equal(parsePageNumber(undefined, "0"), 1);
    assert.equal(parsePageNumber("0", "page_0"), 1);
    assert.equal(parsePageNumber("abc", "123e4567-e89b-12d3-a456-426614174010"), 1);
    assert.equal(parsePageNumber(undefined, undefined), 1);
  });
});

describe("detectDocumentSourceKind and extensionForMime", () => {
  it("classifies PDF and image MIME types and rejects non-viewable MIME types", () => {
    assert.equal(detectDocumentSourceKind("application/pdf"), "pdf");
    assert.equal(detectDocumentSourceKind("APPLICATION/PDF; charset=utf-8"), "pdf");
    assert.equal(detectDocumentSourceKind("image/png"), "image");
    assert.equal(detectDocumentSourceKind("image/heic"), "image");
    assert.equal(
      detectDocumentSourceKind(
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      ),
      null,
    );
    assert.equal(detectDocumentSourceKind("text/plain"), null);
  });

  it("maps viewable MIME types to extensions", () => {
    assert.equal(extensionForMime("application/pdf"), "pdf");
    assert.equal(extensionForMime("image/jpeg"), "jpg");
    assert.equal(extensionForMime("image/png"), "png");
    assert.equal(extensionForMime("image/heif"), "heic");
    assert.equal(extensionForMime("image/svg+xml"), "svg");
    assert.equal(extensionForMime("text/plain"), "bin");
  });
});

describe("magic-byte inspection", () => {
  it("detects PDF including leading BOM or whitespace", () => {
    const pdf = Uint8Array.from([0xef, 0xbb, 0xbf, 0x20, ...asciiBytes("%PDF-1.7\n")]);
    assert.equal(sniffPdfFromBytes(pdf), true);
    assert.equal(detectViewableMimeFromBytes(pdf), "application/pdf");
    assert.equal(sniffPdfFromBase64(uint8ArrayToBase64(asciiBytes("%PDF-1.4"))), true);
    assert.equal(sniffPdfFromBase64("AAAA"), false);
  });

  it("detects PNG, JPEG, GIF, WebP, BMP, HEIC, and BOM-prefixed SVG", () => {
    assert.equal(
      detectViewableMimeFromBytes(
        Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      ),
      "image/png",
    );
    assert.equal(
      detectViewableMimeFromBytes(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0])),
      "image/jpeg",
    );
    assert.equal(detectViewableMimeFromBytes(asciiBytes("GIF89a...")), "image/gif");
    assert.equal(detectViewableMimeFromBytes(asciiBytes("RIFF\0\0\0\0WEBP")), "image/webp");
    assert.equal(detectViewableMimeFromBytes(Uint8Array.from([0x42, 0x4d, 0x00])), "image/bmp");
    assert.equal(
      detectViewableMimeFromBytes(
        Uint8Array.from([0x00, 0x00, 0x00, 0x18, ...asciiBytes("ftypheic")]),
      ),
      "image/heic",
    );
    const bomSvg = Uint8Array.from([0xef, 0xbb, 0xbf, ...asciiBytes(' <svg viewBox="0 0 10 10">')]);
    assert.equal(detectViewableMimeFromBytes(bomSvg), "image/svg+xml");
  });

  it("rejects empty files, plain text, OOXML ZIPs, and legacy OLE2 docs", () => {
    assert.equal(detectViewableMimeFromBytes(new Uint8Array(0)), null);
    assert.equal(detectViewableMimeFromBytes(asciiBytes("Hello world")), null);

    const docx = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
    assert.equal(isKnownNonViewableBytes(docx), true);
    assert.equal(detectViewableMimeFromBytes(docx), null);

    const doc = Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    assert.equal(isKnownNonViewableBytes(doc), true);
    assert.equal(detectViewableMimeFromBytes(doc), null);
  });
});

describe("clampPage and uint8ArrayToBase64", () => {
  it("clamps page numbers safely within totalPages", () => {
    assert.equal(clampPage(-2, 10), 1);
    assert.equal(clampPage(Number.NaN, 10), 1);
    assert.equal(clampPage(4.9, 10), 4);
    assert.equal(clampPage(20, 10), 10);
    assert.equal(clampPage(5, 0), 5);
  });

  it("encodes bytes to standard base64", () => {
    assert.equal(uint8ArrayToBase64(asciiBytes("Orvia")), "T3J2aWE=");
  });
});
