import type { CitationZone } from "@/models/document";
import * as pdfjsLib from "pdfjs-dist/build/pdf";
import "pdfjs-dist/build/pdf.worker.entry";
import { viewerFailure, type ViewerFailure } from "@/utils/viewer-errors";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator } from "react-native";
import { ZoneHighlightOverlay } from "./zone-highlight-overlay";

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
  pdfBytes,
  page,
  zoomScale,
  zone,
  marker,
  focusSequence,
  onPagesLoaded,
  onRenderError,
}: PdfCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const zoneAnchorRef = useRef<HTMLDivElement | null>(null);
  const lastScrolledRef = useRef<{ zone: CitationZone; focus: number } | null>(null);

  const [pdfState, setPdfState] = useState<{
    bytes: Uint8Array;
    doc: pdfjsLib.PDFDocumentProxy;
  } | null>(null);
  const pdfDoc = pdfBytes && pdfState?.bytes === pdfBytes ? pdfState.doc : null;
  const [pageSize, setPageSize] = useState({ width: 0, height: 0 });
  const [containerWidth, setContainerWidth] = useState(720);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const updateWidth = () => {
      if (el.clientWidth > 0) setContainerWidth(el.clientWidth);
    };
    updateWidth();
    const observer = new ResizeObserver(updateWidth);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!pdfBytes) return;
    let active = true;
    let loadedDoc: pdfjsLib.PDFDocumentProxy | null = null;

    const loadingTask = pdfjsLib.getDocument({
      data: pdfBytes.slice(),
      useSystemFonts: true,
      verbosity: 0,
    });

    loadingTask.promise
      .then((doc) => {
        if (!active) {
          void doc.destroy();
          return;
        }
        loadedDoc = doc;
        setPdfState({ bytes: pdfBytes, doc });
        onPagesLoaded(doc.numPages);
      })
      .catch((err: unknown) => {
        if (active) onRenderError(viewerFailure("render", err));
      });

    return () => {
      active = false;
      void loadingTask.destroy();
      if (loadedDoc) void loadedDoc.destroy();
    };
  }, [pdfBytes, onPagesLoaded, onRenderError]);

  useEffect(() => {
    if (!pdfDoc || !canvasRef.current) return;
    let active = true;
    let renderTask: pdfjsLib.RenderTask | null = null;

    const safePage = Math.max(1, Math.min(page, pdfDoc.numPages));

    pdfDoc
      .getPage(safePage)
      .then((pdfPage) => {
        if (!active || !canvasRef.current) return;

        const unscaled = pdfPage.getViewport({ scale: 1 });
        const maxFitWidth = Math.max(280, Math.min(containerWidth - 48, 860));
        const fitScale = maxFitWidth / unscaled.width;
        const viewport = pdfPage.getViewport({ scale: fitScale * zoomScale });

        const dpr = Math.min(window.devicePixelRatio || 2, 3);
        const canvas = canvasRef.current;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;

        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        canvas.style.width = `${viewport.width}px`;
        canvas.style.height = `${viewport.height}px`;

        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        setPageSize({ width: viewport.width, height: viewport.height });

        renderTask = pdfPage.render({ canvasContext: ctx, viewport });
        return renderTask.promise;
      })
      .catch((err: unknown) => {
        if (
          err &&
          typeof err === "object" &&
          "name" in err &&
          err.name === "RenderingCancelledException"
        ) {
          return;
        }
        if (active) onRenderError(viewerFailure("render", err));
      });

    return () => {
      active = false;
      if (renderTask) {
        try {
          renderTask.cancel();
        } catch {
          // Ignore cancellation errors on rapid page changes.
        }
      }
    };
  }, [pdfDoc, page, zoomScale, containerWidth, onRenderError]);

  useEffect(() => {
    if (!zone || !zoneAnchorRef.current || pageSize.height === 0) return;
    if (
      lastScrolledRef.current &&
      lastScrolledRef.current.zone === zone &&
      lastScrolledRef.current.focus === focusSequence
    ) {
      return;
    }
    lastScrolledRef.current = { zone, focus: focusSequence };
    zoneAnchorRef.current.scrollIntoView({
      behavior: "smooth",
      block: "center",
      inline: "center",
    });
  }, [zone, focusSequence, pageSize.height]);

  return (
    <div
      ref={containerRef}
      style={{
        flex: 1,
        overflow: "auto",
        minWidth: "100%",
        padding: "20px 16px 220px 16px",
        display: pdfDoc ? "block" : "flex",
        justifyContent: "center",
        alignItems: "center",
      }}
      className="bg-muted/40"
    >
      {!pdfDoc ? (
        <ActivityIndicator size="large" />
      ) : (
        <div
          style={{
            width: "fit-content",
            minWidth: "100%",
            display: "flex",
            justifyContent: "center",
          }}
        >
          <div
            style={{
              position: "relative",
              width: pageSize.width || "auto",
              height: pageSize.height || "auto",
              backgroundColor: "#ffffff",
              borderRadius: 4,
              boxShadow: "0 2px 14px rgba(0, 0, 0, 0.12)",
            }}
          >
            <canvas ref={canvasRef} style={{ display: "block" }} />
            {zone && pageSize.width > 0 && pageSize.height > 0 && (
              <>
                <div
                  ref={zoneAnchorRef}
                  style={{
                    position: "absolute",
                    left: `${zone.x * 100}%`,
                    top: `${zone.y * 100}%`,
                    width: `${zone.width * 100}%`,
                    height: `${zone.height * 100}%`,
                    pointerEvents: "none",
                  }}
                />
                <ZoneHighlightOverlay
                  zone={zone}
                  marker={marker}
                  focusSequence={focusSequence}
                />
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
