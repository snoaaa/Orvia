"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  SHARED_PDF_MAX_BYTES,
  decideSharedFile,
  firstSharedFile,
  isExpoSharingPath,
  normalizeSharedFileUri,
  sharedFileName,
  shouldClearSharedFile,
  validateSharedFile,
} = require("../src/utils/shared-pdf.ts");

const cand = (extra = {}) => ({
  uri: "file:///data/user/0/com.orvia.mobileapp/cache/share/abc/Course%20notes.pdf",
  name: "Course notes.pdf",
  mimeType: "application/pdf",
  size: 1024,
  ...extra,
});

describe("validating a shared file (#136)", () => {
  it("accepts a PDF and returns what the upload needs", () => {
    const result = validateSharedFile(cand());
    assert.equal(result.ok, true);
    assert.deepEqual(result.file, {
      uri: cand().uri,
      name: "Course notes.pdf",
      mimeType: "application/pdf",
      size: 1024,
    });
  });

  it("normalizes Android single-slash file:/ URIs to file:///", () => {
    const result = validateSharedFile(
      cand({ uri: "file:/data/user/0/com.orvia.mobileapp/cache/expo-sharing/1/notes.pdf" }),
    );
    assert.equal(result.ok, true);
    assert.equal(
      result.file.uri,
      "file:///data/user/0/com.orvia.mobileapp/cache/expo-sharing/1/notes.pdf",
    );
    assert.equal(normalizeSharedFileUri("content://media/external/file/42"), "content://media/external/file/42");
  });

  it("accepts the other PDF MIME type and MIME parameters", () => {
    assert.equal(validateSharedFile(cand({ mimeType: "application/x-pdf" })).ok, true);
    assert.equal(validateSharedFile(cand({ mimeType: "Application/PDF; charset=binary" })).ok, true);
  });

  it("accepts a generic binary or a missing type when the original name ends with .pdf", () => {
    assert.equal(validateSharedFile(cand({ mimeType: "application/octet-stream" })).ok, true);
    assert.equal(validateSharedFile(cand({ mimeType: null })).ok, true);
    assert.equal(
      validateSharedFile(cand({ name: null, uri: "file:///c/scan.PDF", mimeType: "application/octet-stream" })).ok,
      true,
    );
  });

  it("refuses an extensionless generic binary or unknown file even if fallback naming adds .pdf", () => {
    for (const extra of [
      { mimeType: "application/octet-stream", name: "archive", uri: "file:///c/archive" },
      { mimeType: null, name: "unknown", uri: "file:///c/unknown" },
      { mimeType: "", name: null, uri: "file:///c/12345" },
    ]) {
      const result = validateSharedFile(cand(extra));
      assert.equal(result.ok, false, JSON.stringify(extra));
      assert.equal(result.problem, "not_pdf");
    }
  });

  it("refuses anything that is not a PDF", () => {
    for (const extra of [
      { mimeType: "image/png", name: "photo.png" },
      { mimeType: "text/plain", name: "notes.txt" },
      { mimeType: "application/octet-stream", name: "archive.zip" },
      { mimeType: "image/jpeg", name: "scan.pdf" },
    ]) {
      const result = validateSharedFile(cand(extra));
      assert.equal(result.ok, false, JSON.stringify(extra));
      assert.equal(result.problem, "not_pdf");
    }
  });

  it("refuses a share without a file", () => {
    assert.equal(validateSharedFile(cand({ uri: null })).problem, "not_pdf");
  });

  it("accepts a file of exactly 50 MB and refuses one byte more", () => {
    assert.equal(validateSharedFile(cand({ size: SHARED_PDF_MAX_BYTES })).ok, true);
    const tooBig = validateSharedFile(cand({ size: SHARED_PDF_MAX_BYTES + 1 }));
    assert.equal(tooBig.ok, false);
    assert.equal(tooBig.problem, "too_large");
    assert.equal(tooBig.fileName, "Course notes.pdf");
  });

  it("lets the disk/API check decide when the size is unknown", () => {
    const result = validateSharedFile(cand({ size: null }));
    assert.equal(result.ok, true);
    assert.equal(result.file.size, undefined);
  });
});

describe("shared file names (#136)", () => {
  it("falls back to the name in the URI, decoded, then to the given name", () => {
    assert.equal(sharedFileName(cand({ name: null }), "x.pdf"), "Course notes.pdf");
    assert.equal(sharedFileName({ uri: null, name: null, mimeType: null, size: null }, "document.pdf"), "document.pdf");
  });

  it("removes path separators, control chars and dot-only names, and adds .pdf when no extension", () => {
    assert.equal(sharedFileName(cand({ name: "../../etc/passwd" }), "d.pdf"), ".._.._etc_passwd.pdf");
    assert.equal(sharedFileName(cand({ name: "Lecture 3" }), "d.pdf"), "Lecture 3.pdf");
    assert.equal(sharedFileName(cand({ name: "  ", uri: "file:///c/a%ZZ" }), "d.pdf"), "a%ZZ.pdf");
    assert.equal(sharedFileName(cand({ name: ".." }), "fallback.pdf"), "fallback.pdf");
    assert.equal(sharedFileName(cand({ name: "///", uri: null }), "fallback.pdf"), "fallback.pdf");
    assert.equal(sharedFileName(cand({ name: "a\u0000b\n" }), "d.pdf"), "ab.pdf");
  });
});

describe("expo-sharing deep link path matching (#136)", () => {
  it("matches synthetic expo-sharing URLs and ignores app routes", () => {
    for (const url of [
      "orvia://expo-sharing",
      "orvia://expo-sharing/",
      "orvia://expo-sharing?foo=bar",
      "orvia:///expo-sharing",
      "/expo-sharing",
      "expo-sharing",
    ]) {
      assert.equal(isExpoSharingPath(url), true, url);
    }
    for (const url of [null, undefined, "", "/", "orvia://", "orvia://documents", "/expo-sharing/sub"]) {
      assert.equal(isExpoSharingPath(url), false, String(url));
    }
  });
});

describe("which payload is imported (#136)", () => {
  it("takes the first payload that has a file and ignores text and links", () => {
    const text = { uri: null, name: null, mimeType: "text/plain", size: null };
    const a = cand({ name: "a.pdf" });
    const b = cand({ name: "b.pdf" });
    assert.equal(firstSharedFile([null, text, a, b]), a);
    assert.equal(firstSharedFile([text]), null);
    assert.equal(firstSharedFile([]), null);
  });
});

describe("what to do with a share (#136)", () => {
  const ok = validateSharedFile(cand());
  const bad = validateSharedFile(cand({ mimeType: "image/png", name: "p.png" }));
  const big = validateSharedFile(cand({ size: SHARED_PDF_MAX_BYTES + 1 }));
  const decide = (extra) => decideSharedFile({ sessionReady: true, signedIn: true, canManage: true, validation: ok, ...extra });

  it("waits while the session is restored, whatever the rest", () => {
    assert.equal(decide({ sessionReady: false }).action, "wait_for_session");
    assert.equal(decide({ sessionReady: false, signedIn: false }).action, "wait_for_session");
  });

  it("keeps the share while signed out, for after the sign-in", () => {
    assert.equal(decide({ signedIn: false }).action, "wait_for_sign_in");
    assert.equal(decide({ signedIn: false, canManage: false, validation: bad }).action, "wait_for_sign_in");
  });

  it("refuses a user without the right, before looking at the file", () => {
    assert.equal(decide({ canManage: false }).action, "no_permission");
    assert.equal(decide({ canManage: false, validation: bad }).action, "no_permission");
  });

  it("reports an invalid file to a user who can import", () => {
    assert.deepEqual(decide({ validation: bad }), { action: "invalid", problem: "not_pdf", fileName: "p.png" });
    assert.deepEqual(decide({ validation: big }), { action: "invalid", problem: "too_large", fileName: "Course notes.pdf" });
  });

  it("imports a valid PDF for a signed-in user with the right", () => {
    const decision = decide({});
    assert.equal(decision.action, "import");
    assert.equal(decision.file.name, "Course notes.pdf");
  });
});

describe("when the shared copy is cleared (#136)", () => {
  it("clears after a success, a cancel or a dismissal", () => {
    for (const status of ["success", "cancelled", "dismissed"]) assert.equal(shouldClearSharedFile({ status }), true, status);
  });

  it("clears after an error that retrying cannot fix, keeps it after one that Retry can", () => {
    assert.equal(shouldClearSharedFile({ status: "error", retryable: false }), true);
    assert.equal(shouldClearSharedFile({ status: "error", retryable: true }), false);
  });
});
