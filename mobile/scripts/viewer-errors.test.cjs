"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  logViewerFailure,
  viewerFailure,
  viewerStatusForStage,
  withTokenRetry,
} = require("../src/utils/viewer-errors.ts");

describe("document viewer failures (#419)", () => {
  it("blames the connection only when the file did not arrive", () => {
    assert.equal(viewerStatusForStage("download"), "error");
    for (const stage of ["read_file", "load_viewer", "webview", "render"]) {
      assert.equal(viewerStatusForStage(stage), "display", stage);
    }
  });

  it("keeps the technical reason", () => {
    assert.deepEqual(viewerFailure("render", new Error("structuredClone is not defined")), {
      stage: "render",
      message: "structuredClone is not defined",
    });
    assert.equal(viewerFailure("render", "text").message, "text");
    for (const nothing of [undefined, null, "", " ", {}]) {
      assert.equal(viewerFailure("render", nothing).message, "Unknown error");
    }
  });

  it("writes one structured line for adb logcat", (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    logViewerFailure("doc-1", viewerFailure("webview", "x".repeat(1000)));
    const line = warn.mock.calls[0].arguments[0];
    assert.ok(line.startsWith("[viewer] "));
    const data = JSON.parse(line.slice("[viewer] ".length));
    assert.deepEqual([data.documentId, data.stage, data.message.length], ["doc-1", "webview", 300]);
  });
});

describe("token retry of a download (#419)", () => {
  const unauthorized = (err) => /401/.test(err.message);

  it("renews the token once after a 401", async () => {
    const calls = [];
    const result = await withTokenRetry(
      async () => {
        calls.push("run");
        if (calls.length === 1) throw new Error("response has status: 401");
        return "file";
      },
      unauthorized,
      async () => calls.push("renew"),
    );
    assert.equal(result, "file");
    assert.deepEqual(calls, ["run", "renew", "run"]);
  });

  it("does not retry another error, nor a second 401", async () => {
    let runs = 0;
    const fail = (message) => async () => {
      runs += 1;
      throw new Error(message);
    };
    await assert.rejects(withTokenRetry(fail("timeout"), unauthorized, async () => {}), /timeout/);
    assert.equal(runs, 1);
    runs = 0;
    await assert.rejects(withTokenRetry(fail("401"), unauthorized, async () => {}), /401/);
    assert.equal(runs, 2);
  });
});

describe("bundled PDF.js (#419)", () => {
  it("is the legacy build, which works on an older Android WebView", () => {
    for (const name of ["pdf", "pdf.worker"]) {
      const read = (file) =>
        fs.readFileSync(path.join(__dirname, "..", file), "utf8").replace(/\r\n/g, "\n");
      assert.ok(
        read(`assets/pdfjs/${name}.min.txt`) ===
          read(`node_modules/pdfjs-dist/legacy/build/${name}.min.js`),
        name,
      );
    }
  });
});

describe("Android toolbars (#419)", () => {
  it("never renders a Stack.Toolbar without asChild on Android in the settings layout", () => {
    const layout = fs.readFileSync(
      path.join(__dirname, "../src/app/(settings)/_layout.tsx"),
      "utf8",
    );
    const all = layout.match(/<Stack\.Toolbar /g).length;
    const guarded = layout.match(/GLASS \? \(\s*<Stack\.Toolbar /g).length;
    assert.equal(guarded, all);
  });
});
