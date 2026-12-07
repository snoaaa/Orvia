"""0..1 bounding-box normalization and RAGFlow DeepDoc reading-order geometry (#228, #229)."""

from __future__ import annotations

import statistics
from collections.abc import Sequence

from orvia_rag.contracts import CitationZone
from orvia_rag.indexing_pipeline.parsing_ocr.models import ExtractedBlock


def normalize_bbox_to_citation_zone(
    x0: float,
    top: float,
    x1: float,
    bottom: float,
    page_width: float,
    page_height: float,
) -> CitationZone | None:
    """Normalize top-left page coordinates to clamped [0..1] CitationZone (#119, #208)."""
    if page_width <= 0.0 or page_height <= 0.0:
        return None
    nx0 = max(0.0, min(1.0, x0 / page_width))
    ny0 = max(0.0, min(1.0, top / page_height))
    nx1 = max(0.0, min(1.0, x1 / page_width))
    ny1 = max(0.0, min(1.0, bottom / page_height))

    nx0_r = round(nx0, 6)
    ny0_r = round(ny0, 6)
    width = round(nx1 - nx0, 6)
    height = round(ny1 - ny0, 6)
    if width <= 1e-6 or height <= 1e-6:
        return None

    # Clamp rounding drift so x + width <= 1.0 and y + height <= 1.0 strictly hold.
    if nx0_r + width > 1.0:
        width = round(1.0 - nx0_r, 6)
    if ny0_r + height > 1.0:
        height = round(1.0 - ny0_r, 6)
    if width <= 1e-6 or height <= 1e-6:
        return None

    return CitationZone(x=nx0_r, y=ny0_r, width=width, height=height)


def union_zones(zones: Sequence[CitationZone]) -> CitationZone | None:
    """Return the enclosing normalized [0..1] bounding box across multiple CitationZones."""
    if not zones:
        return None
    x0 = min(z.x for z in zones)
    y0 = min(z.y for z in zones)
    x1 = max(z.x + z.width for z in zones)
    y1 = max(z.y + z.height for z in zones)
    return normalize_bbox_to_citation_zone(x0, y0, x1, y1, 1.0, 1.0)


def point_in_bbox(
    px: float,
    py: float,
    bbox: tuple[float, float, float, float],
    *,
    margin: float = 0.0,
) -> bool:
    """Return True when point (px, py) falls inside (x0, top, x1, bottom) within margin."""
    x0, top, x1, bottom = bbox
    return (x0 - margin) <= px <= (x1 + margin) and (top - margin) <= py <= (bottom + margin)


def sort_blocks_reading_order(
    blocks: Sequence[ExtractedBlock],
    *,
    line_tol: float = 0.012,
) -> list[ExtractedBlock]:
    """Sort blocks top-to-bottom, grouping horizontal neighbors per RAGFlow sort_Y_firstly."""
    if len(blocks) <= 1:
        return list(blocks)

    with_geo = [b for b in blocks if b.zone is not None]
    without_geo = [b for b in blocks if b.zone is None]
    with_geo.sort(key=lambda b: (b.zone.y if b.zone else 0.0, b.zone.x if b.zone else 0.0))

    rows: list[list[ExtractedBlock]] = []
    for block in with_geo:
        assert block.zone is not None
        if not rows:
            rows.append([block])
            continue
        prev_zones = [item.zone for item in rows[-1] if item.zone is not None]
        prev_row_y = sum(z.y for z in prev_zones) / len(prev_zones)
        prev_row_h = max(z.height for z in prev_zones)
        adaptive_tol = max(line_tol, prev_row_h * 0.55)
        # Keep tables on their own row band so full-height tables do not capture adjacent prose.
        is_table_involved = block.block_type == "table" or any(
            item.block_type == "table" for item in rows[-1]
        )
        if not is_table_involved and abs(block.zone.y - prev_row_y) <= adaptive_tol:
            rows[-1].append(block)
        else:
            rows.append([block])

    ordered: list[ExtractedBlock] = []
    for row in rows:
        row.sort(key=lambda b: b.zone.x if b.zone else 0.0)
        ordered.extend(row)
    ordered.extend(without_geo)
    return ordered


def _can_merge_blocks(
    prev: ExtractedBlock,
    curr: ExtractedBlock,
    *,
    prev_zone: CitationZone,
    curr_zone: CitationZone,
    median_height: float,
) -> bool:
    """Return True when two consecutive lines belong to the same body paragraph."""
    if prev.block_type != "text" or curr.block_type != "text":
        return False
    if prev.source != curr.source:
        return False
    if (
        prev.font_size is not None
        and curr.font_size is not None
        and abs(prev.font_size - curr.font_size) > 1.0
    ):
        return False

    prev_bottom = prev_zone.y + prev_zone.height
    vertical_gap = curr_zone.y - prev_bottom
    same_line_band = vertical_gap < 0.0 and abs(curr_zone.y - prev_zone.y) <= median_height * 0.65
    close_below = -0.006 <= vertical_gap <= max(0.022, median_height * 1.45)
    if not (same_line_band or close_below):
        return False

    if same_line_band:
        horizontal_gap = curr_zone.x - (prev_zone.x + prev_zone.width)
        return -0.02 <= horizontal_gap <= 0.035

    overlap = min(prev_zone.x + prev_zone.width, curr_zone.x + curr_zone.width) - max(
        prev_zone.x, curr_zone.x
    )
    same_left_margin = abs(prev_zone.x - curr_zone.x) <= 0.06
    return overlap > 0.0 or same_left_margin


def merge_lines_into_blocks(lines: Sequence[ExtractedBlock]) -> list[ExtractedBlock]:
    """Consolidate adjacent body lines into paragraph blocks (RAGFlow _concat_downward)."""
    positioned = sort_blocks_reading_order(lines)
    if len(positioned) <= 1:
        return positioned

    text_heights = [
        b.zone.height
        for b in positioned
        if b.zone is not None and b.block_type == "text" and b.zone.height > 0
    ]
    median_h = statistics.median(text_heights) if text_heights else 0.02

    merged: list[ExtractedBlock] = []
    acc_blocks: list[ExtractedBlock] = []
    acc_texts: list[str] = []
    acc_zones: list[CitationZone] = []
    acc_confs: list[float] = []

    def _flush() -> None:
        if not acc_blocks:
            return
        if len(acc_blocks) == 1:
            merged.append(acc_blocks[0])
            return
        first = acc_blocks[0]
        combined_text = "\n".join(acc_texts).strip()
        combined_zone = union_zones(acc_zones) if acc_zones else None
        mean_conf = (sum(acc_confs) / len(acc_confs)) if acc_confs else first.confidence
        merged.append(
            ExtractedBlock(
                text=combined_text,
                zone=combined_zone,
                block_type=first.block_type,
                confidence=mean_conf,
                source=first.source,
                heading_level=first.heading_level,
                font_size=first.font_size,
                is_bold=first.is_bold,
                table_rows=first.table_rows,
            )
        )

    def _start(block: ExtractedBlock) -> None:
        acc_blocks.clear()
        acc_texts.clear()
        acc_zones.clear()
        acc_confs.clear()
        acc_blocks.append(block)
        acc_texts.append(block.text)
        if block.zone is not None:
            acc_zones.append(block.zone)
        if block.confidence is not None:
            acc_confs.append(block.confidence)

    for block in positioned:
        if block.block_type in {"heading", "table"}:
            _flush()
            acc_blocks.clear()
            acc_texts.clear()
            acc_zones.clear()
            acc_confs.clear()
            merged.append(block)
            continue

        if not acc_blocks:
            _start(block)
            continue

        if block.zone is None or not acc_zones:
            _flush()
            _start(block)
            continue

        prev = acc_blocks[-1]
        prev_zone = acc_zones[-1]
        if _can_merge_blocks(
            prev,
            block,
            prev_zone=prev_zone,
            curr_zone=block.zone,
            median_height=median_h,
        ):
            same_line_band = (block.zone.y - (prev_zone.y + prev_zone.height)) < 0.0 and abs(
                block.zone.y - prev_zone.y
            ) <= median_h * 0.65
            if same_line_band and acc_texts:
                acc_texts[-1] = f"{acc_texts[-1]} {block.text}".strip()
            else:
                acc_texts.append(block.text)
            acc_blocks.append(block)
            acc_zones.append(block.zone)
            if block.confidence is not None:
                acc_confs.append(block.confidence)
        else:
            _flush()
            _start(block)

    _flush()
    return merged
