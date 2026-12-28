"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { resolveUploadImage } = require("../src/utils/image-file.ts");

describe("resolveUploadImage (#137)", () => {
  it("keeps name and MIME consistent for JPEG, PNG and HEIC", () => {
    assert.deepEqual(
      resolveUploadImage({ uri: "file:///a", fileName: "scan.jpeg", mimeType: "image/jpeg" }),
      { name: "scan.jpg", mimeType: "image/jpeg" },
    );
    assert.deepEqual(
      resolveUploadImage({ uri: "file:///a", fileName: "scan.PNG", mimeType: "image/png" }),
      { name: "scan.png", mimeType: "image/png" },
    );
    assert.deepEqual(
      resolveUploadImage({ uri: "file:///a", fileName: "IMG_1.heif", mimeType: "image/heif" }),
      { name: "IMG_1.heic", mimeType: "image/heic" },
    );
  });

  it("falls back to the extension when the browser reports an empty type for HEIC", () => {
    assert.deepEqual(
      resolveUploadImage({ uri: "blob:x", fileName: "IMG_0001.HEIC", mimeType: "" }),
      { name: "IMG_0001.heic", mimeType: "image/heic" },
    );
    assert.deepEqual(
      resolveUploadImage({ uri: "blob:x", fileName: "IMG_0001.heic", mimeType: null }),
      { name: "IMG_0001.heic", mimeType: "image/heic" },
    );
  });

  it("lets the reported MIME win and rewrites the extension (HEIC transcoded to JPEG)", () => {
    assert.deepEqual(
      resolveUploadImage({ uri: "file:///a", fileName: "IMG_0001.HEIC", mimeType: "image/jpeg" }),
      { name: "IMG_0001.jpg", mimeType: "image/jpeg" },
    );
  });

  it("uses the uri extension and a generated name when the picker gives no file name", () => {
    const r = resolveUploadImage({ uri: "file:///cache/x.png", fileName: null, mimeType: null });
    assert.equal(r.mimeType, "image/png");
    assert.match(r.name, /^photo-\d+\.png$/);
  });

  it("normalizes MIME parameters and dot-prefixed file names cleanly", () => {
    assert.deepEqual(
      resolveUploadImage({
        uri: "file:///a",
        fileName: "scan.JPG",
        mimeType: "image/jpeg; charset=binary",
      }),
      { name: "scan.jpg", mimeType: "image/jpeg" },
    );
    const dotOnly = resolveUploadImage({
      uri: "file:///a",
      fileName: ".jpg",
      mimeType: "image/jpeg",
    });
    assert.equal(dotOnly.mimeType, "image/jpeg");
    assert.match(dotOnly.name, /^photo-\d+\.jpg$/);
  });

  it("rejects anything that is not JPEG, PNG or HEIC", () => {
    assert.equal(
      resolveUploadImage({ uri: "file:///a", fileName: "a.gif", mimeType: "image/gif" }),
      null,
    );
    assert.equal(resolveUploadImage({ uri: "file:///a", fileName: "a.pdf", mimeType: null }), null);
    assert.equal(resolveUploadImage({ uri: "blob:x", fileName: null, mimeType: null }), null);
  });
});
