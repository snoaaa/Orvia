import type { CitationZone } from "@/models/document";
import { useAppTheme } from "@/theme";
import { viewerFailure, type ViewerFailure } from "@/utils/viewer-errors";
import { Asset } from "expo-asset";
import { File } from "expo-file-system";
import { type ComponentType, type Ref, useEffect, useRef, useState } from "react";
import { ActivityIndicator, View } from "react-native";
import {
  WebView as RawWebView,
  type WebViewMessageEvent,
  type WebViewProps,
} from "react-native-webview";

// `react-native-webview@14` defaults generic `P = undefined`, which collapses
// `WebViewProps & undefined` to `never` under TypeScript 6 + React 19 types.
type WebViewHandle = RawWebView<Record<string, unknown>>;
const WebView = RawWebView as unknown as ComponentType<
  WebViewProps & { ref?: Ref<WebViewHandle> }
>;

/** A real origin for the page: with none, it has an opaque one (`about:blank`) and browser features fail. */
const VIEWER_BASE_URL = "https://localhost";

// The **legacy** build of pdfjs-dist 3.11.174 (`legacy/build/*.min.js`). The default build needs functions such as
// `structuredClone` that phones with an older Android System WebView do not have (#419).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const PDF_JS_ASSET = require("../../../assets/pdfjs/pdf.min.txt");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const PDF_WORKER_ASSET = require("../../../assets/pdfjs/pdf.worker.min.txt");

interface PdfJsScripts {
  pdfJs: string;
  workerJs: string;
}

let cachedScriptsPromise: Promise<PdfJsScripts> | null = null;

async function readAssetText(moduleId: number): Promise<string> {
  const asset = Asset.fromModule(moduleId);
  if (!asset.localUri) {
    await asset.downloadAsync();
  }
  const uri = asset.localUri ?? asset.uri;
  try {
    return await new File(uri).text();
  } catch {
    const response = await fetch(uri);
    return response.text();
  }
}

function loadPdfJsScripts(): Promise<PdfJsScripts> {
  if (!cachedScriptsPromise) {
    cachedScriptsPromise = Promise.all([
      readAssetText(PDF_JS_ASSET),
      readAssetText(PDF_WORKER_ASSET),
    ])
      .then(([pdfJs, workerJs]) => ({
        // Prevent any literal `</script` sequence inside minified code from closing the tag.
        pdfJs: pdfJs.replace(/<\/script/gi, "<\\/script"),
        workerJs: workerJs.replace(/<\/script/gi, "<\\/script"),
      }))
      .catch((err) => {
        cachedScriptsPromise = null;
        throw err;
      });
  }
  return cachedScriptsPromise;
}

function buildViewerHtml(scripts: PdfJsScripts, isDark: boolean): string {
  const deskBg = isDark ? "#2a2a2c" : "#f3f3f4";
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=4.0, user-scalable=yes" />
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    min-height: 100%;
    background: ${deskBg};
    -webkit-tap-highlight-color: transparent;
  }
  #stage {
    min-height: 100vh;
    width: max-content;
    min-width: 100%;
    padding: 16px 12px 220px 12px;
  }
  #page-wrap {
    position: relative;
    margin: 0 auto;
    background: #ffffff;
    border-radius: 4px;
    box-shadow: 0 2px 12px rgba(0, 0, 0, 0.14);
    overflow: hidden;
  }
  #pdf-canvas {
    display: block;
  }
  #zone-box {
    position: absolute;
    display: none;
    background: rgba(245, 158, 11, 0.22);
    border: 1.5px solid rgba(217, 119, 6, 0.9);
    border-radius: 5px;
    pointer-events: none;
    transition: opacity 0.2s ease;
  }
  #zone-badge {
    position: absolute;
    top: -11px;
    left: -2px;
    background: #d97706;
    color: #ffffff;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    font-size: 10px;
    font-weight: 600;
    line-height: 1;
    padding: 2px 5px;
    border-radius: 5px;
    display: none;
  }
  @keyframes zonePulse {
    0% { transform: scale(1); }
    45% { transform: scale(1.025); }
    100% { transform: scale(1); }
  }
  .pulse {
    animation: zonePulse 0.42s ease-out;
  }
</style>
</head>
<body>
<div id="stage">
  <div id="page-wrap">
    <canvas id="pdf-canvas"></canvas>
    <div id="zone-box"><span id="zone-badge"></span></div>
  </div>
</div>
<script>
(function() {
  // First error thrown while the scripts below load: it is the real cause of what fails later.
  window.__orviaScriptError = null;
  window.addEventListener("error", function(event) {
    if (!window.__orviaScriptError) {
      window.__orviaScriptError = event.message || "Script error";
    }
  });
  // at() is missing before Chrome 92, and the legacy build of PDF.js does not bring it.
  function at(index) {
    var i = Math.trunc(index) || 0;
    return this[i < 0 ? this.length + i : i];
  }
  [Array.prototype, String.prototype, Object.getPrototypeOf(Uint8Array.prototype)].forEach(function(proto) {
    if (!proto.at) {
      Object.defineProperty(proto, "at", { value: at, writable: true, configurable: true });
    }
  });
})();
</script>
<script>${scripts.workerJs}</script>
<script>${scripts.pdfJs}</script>
<script>
(function() {
  var pdfDoc = null;
  var currentRenderTask = null;
  var activePage = 1;
  var activeScale = 1;
  var activeZone = null;
  var activeMarker = null;

  function post(payload) {
    if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
      window.ReactNativeWebView.postMessage(JSON.stringify(payload));
    }
  }

  function postError(err, fallback) {
    var message = (err && err.message) || fallback;
    if (window.__orviaScriptError) message += " (script: " + window.__orviaScriptError + ")";
    post({ type: "error", message: message });
  }

  function decodeBase64(b64) {
    var bin = atob(b64);
    var len = bin.length;
    var bytes = new Uint8Array(len);
    for (var i = 0; i < len; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  }

  function applyZone(zone, marker, shouldFocus) {
    var box = document.getElementById("zone-box");
    var badge = document.getElementById("zone-badge");
    if (!zone) {
      box.style.display = "none";
      return;
    }
    box.style.left = (zone.x * 100) + "%";
    box.style.top = (zone.y * 100) + "%";
    box.style.width = (zone.width * 100) + "%";
    box.style.height = (zone.height * 100) + "%";
    box.style.display = "block";

    if (marker !== null && marker !== undefined) {
      badge.textContent = String(marker);
      badge.style.top = zone.y < 0.04 ? "2px" : "-11px";
      badge.style.left = zone.x < 0.03 ? "2px" : "-2px";
      badge.style.display = "inline-block";
    } else {
      badge.style.display = "none";
    }

    if (shouldFocus) {
      box.classList.remove("pulse");
      void box.offsetWidth;
      box.classList.add("pulse");
      requestAnimationFrame(function() {
        box.scrollIntoView({ behavior: "smooth", block: "center", inline: "center" });
      });
    }
  }

  function renderCurrent(shouldFocus) {
    if (!pdfDoc) return;
    var pageNum = Math.max(1, Math.min(activePage, pdfDoc.numPages));
    activePage = pageNum;
    if (currentRenderTask) {
      try { currentRenderTask.cancel(); } catch (e) {}
      currentRenderTask = null;
    }

    pdfDoc.getPage(pageNum).then(function(page) {
      var unscaled = page.getViewport({ scale: 1 });
      var availableWidth = Math.max(260, window.innerWidth - 24);
      var fitScale = availableWidth / unscaled.width;
      var cssScale = fitScale * activeScale;
      var dpr = Math.min(window.devicePixelRatio || 2, 3);
      var viewport = page.getViewport({ scale: cssScale });

      var wrap = document.getElementById("page-wrap");
      var canvas = document.getElementById("pdf-canvas");
      var ctx = canvas.getContext("2d");

      wrap.style.width = viewport.width + "px";
      wrap.style.height = viewport.height + "px";
      canvas.width = Math.floor(viewport.width * dpr);
      canvas.height = Math.floor(viewport.height * dpr);
      canvas.style.width = viewport.width + "px";
      canvas.style.height = viewport.height + "px";

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      var task = page.render({ canvasContext: ctx, viewport: viewport });
      currentRenderTask = task;

      return task.promise.then(function() {
        currentRenderTask = null;
        applyZone(activeZone, activeMarker, shouldFocus);
      });
    }).catch(function(err) {
      if (err && err.name === "RenderingCancelledException") return;
      postError(err, "PDF render error");
    });
  }

  var resizeTimer = null;
  window.addEventListener("resize", function() {
    if (!pdfDoc) return;
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function() {
      renderCurrent(false);
    }, 120);
  });

  window.__orviaPdf = {
    load: function(opts) {
      try {
        if (pdfDoc) {
          try { pdfDoc.destroy(); } catch (e) {}
          pdfDoc = null;
        }
        var bytes = decodeBase64(opts.base64);
        activePage = opts.page || 1;
        activeScale = opts.scale || 1;
        activeZone = opts.zone || null;
        activeMarker = opts.marker !== undefined ? opts.marker : null;

        pdfjsLib.getDocument({ data: bytes, useSystemFonts: true, verbosity: 0 }).promise
          .then(function(doc) {
            pdfDoc = doc;
            post({ type: "loaded", totalPages: doc.numPages });
            renderCurrent(true);
          })
          .catch(function(err) {
            postError(err, "Unable to open PDF");
          });
      } catch (err) {
        postError(err, "Invalid PDF data");
      }
    },
    update: function(opts) {
      var pageChanged = opts.page !== activePage;
      var scaleChanged = opts.scale !== activeScale;
      activePage = opts.page || 1;
      activeScale = opts.scale || 1;
      activeZone = opts.zone || null;
      activeMarker = opts.marker !== undefined ? opts.marker : null;
      if (pageChanged || scaleChanged) {
        renderCurrent(Boolean(opts.focus));
      } else {
        applyZone(activeZone, activeMarker, Boolean(opts.focus));
      }
    }
  };

  post({ type: "ready" });
})();
</script>
</body>
</html>`;
}

interface PdfCanvasProps {
  pdfBase64?: string;
  pdfBytes?: Uint8Array;
  page: number;
  zoomScale: number;
  zone: CitationZone | null;
  marker?: number | null;
  focusSequence: number;
  onPagesLoaded: (totalPages: number) => void;
  onRenderError: (failure: ViewerFailure) => void;
}

export function PdfCanvas({
  pdfBase64,
  page,
  zoomScale,
  zone,
  marker,
  focusSequence,
  onPagesLoaded,
  onRenderError,
}: PdfCanvasProps) {
  const { resolvedScheme } = useAppTheme();
  const webViewRef = useRef<WebViewHandle>(null);
  const [html, setHtml] = useState<string | null>(null);
  // Counts the "ready" messages: each one is a fresh page that needs the document (again).
  const [readyCount, setReadyCount] = useState(0);
  const hasLoadedDocRef = useRef(false);
  const prevFocusRef = useRef(focusSequence);

  useEffect(() => {
    let active = true;
    loadPdfJsScripts()
      .then((scripts) => {
        if (active) {
          setHtml(buildViewerHtml(scripts, resolvedScheme === "dark"));
        }
      })
      .catch((err: unknown) => {
        if (active) onRenderError(viewerFailure("load_viewer", err));
      });
    return () => {
      active = false;
    };
  }, [resolvedScheme, onRenderError]);

  useEffect(() => {
    hasLoadedDocRef.current = false;
  }, [pdfBase64]);

  useEffect(() => {
    if (readyCount === 0 || !pdfBase64) return;

    if (!hasLoadedDocRef.current) {
      hasLoadedDocRef.current = true;
      prevFocusRef.current = focusSequence;
      const payload = JSON.stringify({
        base64: pdfBase64,
        page,
        scale: zoomScale,
        zone,
        marker: marker ?? null,
      });
      webViewRef.current?.injectJavaScript(`window.__orviaPdf && window.__orviaPdf.load(${payload}); true;`);
      return;
    }

    const focus = prevFocusRef.current !== focusSequence;
    prevFocusRef.current = focusSequence;
    const updatePayload = JSON.stringify({
      page,
      scale: zoomScale,
      zone,
      marker: marker ?? null,
      focus,
    });
    webViewRef.current?.injectJavaScript(`window.__orviaPdf && window.__orviaPdf.update(${updatePayload}); true;`);
  }, [readyCount, pdfBase64, page, zoomScale, zone, marker, focusSequence]);

  const handleMessage = (event: WebViewMessageEvent) => {
    try {
      const msg = JSON.parse(event.nativeEvent.data) as {
        type: string;
        totalPages?: number;
        message?: string;
      };
      if (msg.type === "ready") {
        hasLoadedDocRef.current = false;
        setReadyCount((n) => n + 1);
      } else if (msg.type === "loaded" && typeof msg.totalPages === "number") {
        onPagesLoaded(msg.totalPages);
      } else if (msg.type === "error") {
        onRenderError(viewerFailure("render", msg.message));
      }
    } catch {
      // Ignore malformed messages.
    }
  };

  if (!html) {
    return (
      <View className="flex-1 items-center justify-center bg-muted/40">
        <ActivityIndicator size="large" />
      </View>
    );
  }

  return (
    <View className="flex-1 bg-muted/40">
      <WebView
        key={resolvedScheme}
        ref={webViewRef}
        originWhitelist={["*"]}
        source={{ html, baseUrl: VIEWER_BASE_URL }}
        javaScriptEnabled
        domStorageEnabled
        scalesPageToFit={false}
        onMessage={handleMessage}
        onError={({ nativeEvent }) =>
          onRenderError(
            viewerFailure("webview", `${nativeEvent.code}: ${nativeEvent.description}`),
          )
        }
        onHttpError={({ nativeEvent }) =>
          onRenderError(viewerFailure("webview", `HTTP ${nativeEvent.statusCode}`))
        }
        // The system can stop the page when memory is short (Android, then iOS). Without a handler the
        // document stays blank.
        onRenderProcessGone={({ nativeEvent }) =>
          onRenderError(
            viewerFailure(
              "webview",
              nativeEvent.didCrash ? "Render process crashed" : "Render process killed",
            ),
          )
        }
        onContentProcessDidTerminate={() =>
          onRenderError(viewerFailure("webview", "Content process terminated"))
        }
        style={{ flex: 1, backgroundColor: "transparent" }}
      />
    </View>
  );
}
