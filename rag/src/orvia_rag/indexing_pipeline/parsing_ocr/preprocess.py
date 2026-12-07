"""Image preprocessing for scans & photos: HEIC decode, EXIF rotate, denoise, deskew (#229)."""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from PIL import Image, ImageOps, UnidentifiedImageError

try:
    from pillow_heif import register_heif_opener
except ImportError:  # pragma: no cover - optional only if package explicitly excluded
    register_heif_opener = None  # type: ignore[assignment]

from orvia_rag.contracts import CitationZone
from orvia_rag.indexing_pipeline.parsing_ocr.geometry import normalize_bbox_to_citation_zone
from orvia_rag.indexing_pipeline.parsing_ocr.models import PdfExtractionError


class VisualExtractionError(PdfExtractionError):
    """Non-retryable failure raised when a scan or photo cannot be decoded for OCR."""

    def __init__(self, message: str, *, error_code: str = "RAG_IMAGE_CORRUPTED") -> None:
        super().__init__(message, error_code=error_code)


@dataclass(slots=True)
class ImagePreprocessingResult:
    """Preprocessed RGB image paired with coordinate mapping back to original page geometry."""

    rgb_array: np.ndarray[Any, Any]
    original_width: int
    original_height: int
    processed_width: int
    processed_height: int
    scale_factor: float
    deskew_angle_degrees: float
    exif_rotated: bool
    heic_converted: bool
    denoised: bool
    # 2x3 affine matrix mapping processed pixel (x, y) -> original pixel (ox, oy).
    inverse_affine_2x3: tuple[tuple[float, float, float], tuple[float, float, float]] | None = None


def load_image_with_exif_and_heic(image_path: Path | str) -> tuple[Image.Image, bool, bool]:
    """Decode JPEG/PNG/HEIC/WebP images cleanly with EXIF orientation normalization."""
    path = Path(image_path)
    if register_heif_opener is not None:
        register_heif_opener()

    heic_converted = path.suffix.lower() in {".heic", ".heif"}
    try:
        with Image.open(path) as raw_img:
            if (raw_img.format or "").upper() in {"HEIF", "HEIC"}:
                heic_converted = True
            exif = raw_img.getexif()
            orientation = exif.get(274, 1) if exif else 1
            exif_rotated = orientation != 1
            transposed = ImageOps.exif_transpose(raw_img)
            rgb = transposed.convert("RGB")
            return rgb, exif_rotated, heic_converted
    except (UnidentifiedImageError, OSError, ValueError) as exc:
        raise VisualExtractionError(
            f"Unable to decode image document '{path.name}': {type(exc).__name__}",
            error_code="RAG_IMAGE_CORRUPTED",
        ) from exc


def rasterize_pdf_pages_rgb(
    pdf_path: Path | str,
    page_numbers: Sequence[int],
    *,
    dpi: int = 200,
) -> dict[int, Image.Image]:
    """Render specific 1-based PDF page numbers to RGB PIL images via pypdfium2."""
    import pypdfium2 as pdfium

    target_pages = sorted({p for p in page_numbers if p >= 1})
    if not target_pages:
        return {}

    path = Path(pdf_path)
    scale = max(72, dpi) / 72.0
    rendered: dict[int, Image.Image] = {}
    pdf = pdfium.PdfDocument(str(path))
    try:
        total = len(pdf)
        for page_no in target_pages:
            if page_no > total:
                continue
            page = pdf[page_no - 1]
            bitmap = page.render(scale=scale)
            try:
                rendered[page_no] = bitmap.to_pil().convert("RGB")
            finally:
                bitmap.close()
                page.close()
    finally:
        pdf.close()
    return rendered


def estimate_skew_angle_degrees(
    gray: np.ndarray[Any, Any],
    *,
    max_degrees: float = 15.0,
) -> float:
    """Estimate document skew angle in degrees from horizontal text-line components."""
    height, width = gray.shape[:2]
    if height < 64 or width < 64:
        return 0.0

    # Downsample moderately for fast, consistent morphological text-line estimation.
    scale = min(1.0, 1000.0 / max(width, height))
    if scale < 1.0:
        resized = cv2.resize(
            gray,
            (max(32, int(width * scale)), max(32, int(height * scale))),
            interpolation=cv2.INTER_AREA,
        )
    else:
        resized = gray

    blurred = cv2.GaussianBlur(resized, (5, 5), 0)
    _, thresh = cv2.threshold(blurred, 0, 255, cv2.THRESH_BINARY_INV + cv2.THRESH_OTSU)
    # Connect characters horizontally into text line strips so contour angles track text baseline.
    kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (25, 3))
    dilated = cv2.dilate(thresh, kernel, iterations=1)
    contours, _ = cv2.findContours(dilated, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)

    angles: list[float] = []
    weights: list[float] = []
    min_box_w = max(24.0, resized.shape[1] * 0.05)

    for contour in contours:
        rect = cv2.minAreaRect(contour)
        rect_w, rect_h = rect[1]
        if rect_w < 1.0 or rect_h < 1.0:
            continue
        long_side = max(rect_w, rect_h)
        short_side = min(rect_w, rect_h)
        if long_side < min_box_w or (long_side / max(1.0, short_side)) < 2.2:
            continue

        raw_angle = float(rect[2])
        angle = raw_angle + 90.0 if rect_w < rect_h else raw_angle
        # Normalize cleanly into [-45, 45) independent of OpenCV 4.x/5.x angle convention.
        angle = ((angle + 45.0) % 90.0) - 45.0

        if abs(angle) <= max_degrees:
            angles.append(angle)
            weights.append(long_side)

    if len(angles) < 2:
        return 0.0

    # Weighted median via sorting suppresses outlier page borders/stamps.
    paired = sorted(zip(angles, weights, strict=True), key=lambda pair: pair[0])
    total_w = sum(w for _, w in paired)
    acc = 0.0
    for angle, weight in paired:
        acc += weight
        if acc >= total_w * 0.5:
            return round(angle, 3)
    return 0.0


def _apply_noise_and_contrast_cleanup(
    rgb: np.ndarray[Any, Any],
    *,
    enable_denoise: bool,
) -> tuple[np.ndarray[Any, Any], bool]:
    """Smooth high-frequency camera grain and normalize dim lighting cleanly."""
    if not enable_denoise:
        return rgb, False

    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    # Estimate sensor noise via Laplacian variance difference vs smoothed image.
    lap_var = float(cv2.Laplacian(gray, cv2.CV_64F).var())
    cleaned = rgb
    denoised = False
    if lap_var > 650.0:
        # Bilateral filter removes grain while keeping crisp character edges intact for DBNet.
        cleaned = cv2.bilateralFilter(rgb, d=5, sigmaColor=35, sigmaSpace=35)
        denoised = True

    # Apply gentle CLAHE luminance normalization only when lighting contrast is uneven or dim.
    p5, p95 = np.percentile(gray, [5, 95])
    mean_luma = float(gray.mean())
    if (p95 - p5) < 110 or mean_luma < 115.0:
        lab = cv2.cvtColor(cleaned, cv2.COLOR_RGB2LAB)
        l_ch, a_ch, b_ch = cv2.split(lab)
        clahe = cv2.createCLAHE(clipLimit=1.8, tileGridSize=(8, 8))
        l_norm = clahe.apply(l_ch)
        cleaned = cv2.cvtColor(cv2.merge((l_norm, a_ch, b_ch)), cv2.COLOR_LAB2RGB)
        denoised = True

    return cleaned, denoised


def _invert_2x3_affine(
    forward_2x3: np.ndarray[Any, Any],
) -> tuple[tuple[float, float, float], tuple[float, float, float]]:
    """Compute exact 2x3 inverse affine transform matrix."""
    mat3 = np.vstack([forward_2x3, [0.0, 0.0, 1.0]])
    inv3 = np.linalg.inv(mat3)
    return (
        (float(inv3[0, 0]), float(inv3[0, 1]), float(inv3[0, 2])),
        (float(inv3[1, 0]), float(inv3[1, 1]), float(inv3[1, 2])),
    )


def prepare_image_for_ocr(
    img: Image.Image,
    *,
    max_dimension: int = 2400,
    min_dimension: int = 900,
    enable_deskew: bool = True,
    enable_denoise: bool = True,
    max_deskew_degrees: float = 15.0,
    exif_rotated: bool = False,
    heic_converted: bool = False,
) -> ImagePreprocessingResult:
    """Normalize resolution, reduce noise, deskew, and track inverse mapping to original image."""
    orig_w, orig_h = img.size
    if orig_w <= 0 or orig_h <= 0:
        raise VisualExtractionError(
            "Image has zero width or height.", error_code="RAG_IMAGE_CORRUPTED"
        )

    rgb_pil = img.convert("RGB") if img.mode != "RGB" else img
    max_side = max(orig_w, orig_h)
    min_side = min(orig_w, orig_h)

    scale = 1.0
    if max_side > max_dimension:
        scale = max_dimension / float(max_side)
    elif min_side < min_dimension and max_side < max_dimension:
        upscale = min(2.0, min_dimension / float(min_side))
        if round(max_side * upscale) <= max_dimension:
            scale = upscale

    if not math.isclose(scale, 1.0, rel_tol=1e-4):
        target_w = max(1, round(orig_w * scale))
        target_h = max(1, round(orig_h * scale))
        rgb_pil = rgb_pil.resize((target_w, target_h), Image.Resampling.LANCZOS)
    else:
        target_w, target_h = orig_w, orig_h

    arr: np.ndarray[Any, Any] = np.asarray(rgb_pil, dtype=np.uint8)
    arr, denoised = _apply_noise_and_contrast_cleanup(arr, enable_denoise=enable_denoise)

    # Forward affine mapping original pixels (ox, oy) -> processed pixels (px, py).
    sx = float(target_w) / float(orig_w)
    sy = float(target_h) / float(orig_h)
    forward = np.array([[sx, 0.0, 0.0], [0.0, sy, 0.0]], dtype=np.float64)

    applied_angle = 0.0
    proc_w, proc_h = target_w, target_h
    if enable_deskew:
        gray = cv2.cvtColor(arr, cv2.COLOR_RGB2GRAY)
        est_angle = estimate_skew_angle_degrees(gray, max_degrees=max_deskew_degrees)
        if abs(est_angle) >= 0.45:
            applied_angle = est_angle
            center = (target_w / 2.0, target_h / 2.0)
            rot = cv2.getRotationMatrix2D(center, applied_angle, 1.0)
            cos_v = abs(float(rot[0, 0]))
            sin_v = abs(float(rot[0, 1]))
            new_w = max(1, math.ceil((target_h * sin_v) + (target_w * cos_v)))
            new_h = max(1, math.ceil((target_h * cos_v) + (target_w * sin_v)))
            rot[0, 2] += (new_w / 2.0) - center[0]
            rot[1, 2] += (new_h / 2.0) - center[1]

            arr = cv2.warpAffine(
                arr,
                rot,
                (new_w, new_h),
                flags=cv2.INTER_CUBIC,
                borderMode=cv2.BORDER_CONSTANT,
                borderValue=(255, 255, 255),
            )
            proc_w, proc_h = new_w, new_h
            # Compose rot * [scale_matrix; 0 0 1].
            rot3 = np.vstack([rot, [0.0, 0.0, 1.0]])
            scale3 = np.vstack([forward, [0.0, 0.0, 1.0]])
            forward = (rot3 @ scale3)[:2, :]

    inv_affine = _invert_2x3_affine(forward)
    return ImagePreprocessingResult(
        rgb_array=arr,
        original_width=orig_w,
        original_height=orig_h,
        processed_width=proc_w,
        processed_height=proc_h,
        scale_factor=scale,
        deskew_angle_degrees=applied_angle,
        exif_rotated=exif_rotated,
        heic_converted=heic_converted,
        denoised=denoised,
        inverse_affine_2x3=inv_affine,
    )


def map_quad_to_original_zone(
    quad: Sequence[Sequence[float]] | np.ndarray[Any, Any] | None,
    prep: ImagePreprocessingResult,
) -> CitationZone | None:
    """Project an OCR polygon back through inverse scale/deskew into original 0..1 coordinates."""
    if quad is None or len(quad) == 0:
        return None
    xs: list[float] = []
    ys: list[float] = []
    inv = prep.inverse_affine_2x3
    for pt in quad:
        px = float(pt[0])
        py = float(pt[1])
        if inv is not None:
            ox = (inv[0][0] * px) + (inv[0][1] * py) + inv[0][2]
            oy = (inv[1][0] * px) + (inv[1][1] * py) + inv[1][2]
        else:
            ox, oy = px, py
        xs.append(ox)
        ys.append(oy)

    return normalize_bbox_to_citation_zone(
        min(xs),
        min(ys),
        max(xs),
        max(ys),
        float(prep.original_width),
        float(prep.original_height),
    )
