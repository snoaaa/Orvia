"""Deterministic builder for the Orvia RAG sample evaluation corpus (#207, §9).

Run with:
    python rag/eval/build_corpus.py
Requires optional ``eval`` dependencies (``pillow``, ``pillow-heif``, ``reportlab``).
"""

from __future__ import annotations

import csv
import hashlib
import json
import random
import sys
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from PIL import Image, ImageDraw, ImageFont
from pillow_heif import from_pillow as heif_from_pillow
from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas as rl_canvas
from reportlab.platypus import Table, TableStyle

_RAG_ROOT = Path(__file__).resolve().parents[1]
if str(_RAG_ROOT / "src") not in sys.path:
    sys.path.insert(0, str(_RAG_ROOT / "src"))

from orvia_rag.contracts import AccessRuleSnapshot, CitationZone, LanguageCode  # noqa: E402
from orvia_rag.eval.corpus import (  # noqa: E402
    AcceptanceCriterion,
    AccessScenario,
    AccessScenarioType,
    CorpusConversation,
    CorpusConversationTurn,
    CorpusDocumentPage,
    CorpusDocumentSpec,
    CorpusFormat,
    CorpusQuestion,
    ExpectedCitation,
    QuestionCategory,
    QuestionDifficulty,
    UnanswerableQuestion,
    verify_corpus_integrity,
)

_CORPUS_DIR = _RAG_ROOT / "eval" / "corpus"
_DOCS_DIR = _CORPUS_DIR / "documents"

_NS = uuid.UUID("7f3d58c0-4b2a-4989-a2f8-9c303a097ae6")


def _det_uuid(key: str) -> str:
    return str(uuid.uuid5(_NS, key))


SCHOOL_MAIN = _det_uuid("school:orvia-academy-main")
SCHOOL_OTHER = _det_uuid("school:orvia-academy-annex")

SPACE_FR_ADMIN = _det_uuid("space:fr-admin")
SPACE_EN_ACAD = _det_uuid("space:en-academic")
SPACE_BI_OPS = _det_uuid("space:bilingual-ops")
SPACE_RESTRICTED_GROUP = _det_uuid("space:restricted-group")

GROUP_ROBOTICS = _det_uuid("group:robotics-club")
USER_STUDENT = _det_uuid("user:student-1")
USER_STAFF = _det_uuid("user:staff-1")
USER_OUTSIDER = _det_uuid("user:outsider-school-2")


def _load_font(size: int, *, bold: bool = False) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = [
        r"C:\Windows\Fonts\arialbd.ttf" if bold else r"C:\Windows\Fonts\arial.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
        if bold
        else "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    ]
    for path_str in candidates:
        font_path = Path(path_str)
        if font_path.is_file():
            return ImageFont.truetype(str(font_path), size=size)
    return ImageFont.load_default()


@dataclass(frozen=True)
class _PageDraft:
    title: str
    paragraphs: list[tuple[str, str]]  # (zone_id, text)
    table: list[list[str]] | None = None
    stamp: str | None = None


@dataclass(frozen=True)
class _DocBlueprint:
    key: str
    filename: str
    format: CorpusFormat
    mime_type: str
    language: LanguageCode
    title: str
    space_id: str
    access_scenario: AccessScenarioType
    access_rules: list[AccessRuleSnapshot]
    deleted: bool
    pages: list[_PageDraft]


def _render_native_pdf(
    out_path: Path,
    doc_title: str,
    pages: list[_PageDraft],
) -> list[CorpusDocumentPage]:
    page_w, page_h = A4
    c = rl_canvas.Canvas(str(out_path), pagesize=A4)
    c.setTitle(doc_title)
    c.setAuthor("Orvia Synthetic Corpus")

    rendered_pages: list[CorpusDocumentPage] = []
    for idx, draft in enumerate(pages, start=1):
        zones: dict[str, CitationZone] = {}
        y = page_h - 56.0
        c.setFont("Helvetica-Bold", 15)
        c.drawString(52.0, y, draft.title)
        zones["heading"] = CitationZone(
            x=round(50.0 / page_w, 4),
            y=round((page_h - (y + 18.0)) / page_h, 4),
            width=0.82,
            height=round(24.0 / page_h, 4),
        )
        y -= 30.0
        c.setFont("Helvetica", 9)
        c.setFillColor(colors.grey)
        c.drawString(52.0, y, f"Orvia Academy Reference Corpus - Page {idx}/{len(pages)}")
        c.setFillColor(colors.black)
        y -= 26.0

        all_texts: list[str] = [draft.title]
        for zone_id, para in draft.paragraphs:
            c.setFont("Helvetica", 10.5)
            words = para.split()
            lines: list[str] = []
            current = ""
            for w in words:
                candidate = f"{current} {w}".strip()
                if len(candidate) <= 84:
                    current = candidate
                else:
                    lines.append(current)
                    current = w
            if current:
                lines.append(current)

            top_y = y + 12.0
            for ln in lines:
                c.drawString(52.0, y, ln)
                y -= 15.0
            bottom_y = y + 6.0
            zones[zone_id] = CitationZone(
                x=round(50.0 / page_w, 4),
                y=round(max(0.0, (page_h - top_y) / page_h), 4),
                width=0.84,
                height=round(max(0.015, (top_y - bottom_y) / page_h), 4),
            )
            all_texts.append(para)
            y -= 14.0

        tables_list: list[list[list[str]]] = []
        if draft.table:
            tbl = Table(draft.table, colWidths=[110.0, 190.0, 175.0])
            tbl.setStyle(
                TableStyle(
                    [
                        ("BACKGROUND", (0, 0), (-1, 0), colors.Color(0.88, 0.91, 0.96)),
                        ("TEXTCOLOR", (0, 0), (-1, -1), colors.black),
                        ("GRID", (0, 0), (-1, -1), 0.6, colors.grey),
                        ("FONTNAME", (0, 0), (-1, 0), "Helvetica-Bold"),
                        ("FONTNAME", (0, 1), (-1, -1), "Helvetica"),
                        ("FONTSIZE", (0, 0), (-1, -1), 9.5),
                        ("LEFTPADDING", (0, 0), (-1, -1), 6),
                        ("TOPPADDING", (0, 0), (-1, -1), 5),
                        ("BOTTOMPADDING", (0, 0), (-1, -1), 5),
                    ]
                )
            )
            tw, th = tbl.wrapOn(c, page_w - 104.0, y)
            tbl_y = max(54.0, y - th)
            tbl.drawOn(c, 52.0, tbl_y)
            zones["table"] = CitationZone(
                x=round(52.0 / page_w, 4),
                y=round(max(0.0, (page_h - (tbl_y + th)) / page_h), 4),
                width=round(min(0.88, tw / page_w), 4),
                height=round(min(0.5, th / page_h), 4),
            )
            tables_list.append(draft.table)
            for row in draft.table:
                all_texts.append(" | ".join(row))

        c.showPage()
        rendered_pages.append(
            CorpusDocumentPage(
                page_or_image_id=f"page-{idx}",
                page_number=idx,
                text="\n".join(all_texts),
                tables=tables_list,
                expected_zone_boxes=zones,
            )
        )
    c.save()
    return rendered_pages


def _draw_page_bitmap(
    draft: _PageDraft,
    *,
    width: int,
    height: int,
    page_idx: int,
    total_pages: int,
    seed: int,
    phone_photo_style: bool,
) -> tuple[Image.Image, dict[str, CitationZone]]:
    rng = random.Random(seed)
    bg_color = (212, 206, 195) if phone_photo_style else (250, 248, 241)
    sheet = Image.new("RGB", (width, height), bg_color)
    draw = ImageDraw.Draw(sheet)

    margin_x = 90 if phone_photo_style else 76
    top_pad = 95 if phone_photo_style else 72
    if phone_photo_style:
        draw.rectangle(
            [margin_x - 35, top_pad - 35, width - margin_x + 35, height - top_pad + 35],
            fill=(252, 250, 244),
            outline=(165, 160, 152),
            width=4,
        )

    title_font = _load_font(34 if phone_photo_style else 30, bold=True)
    body_font = _load_font(24 if phone_photo_style else 22, bold=False)
    small_font = _load_font(18, bold=False)
    bold_font = _load_font(22, bold=True)

    zones: dict[str, CitationZone] = {}
    y = top_pad
    draw.text((margin_x, y), draft.title, fill=(22, 28, 38), font=title_font)
    zones["heading"] = CitationZone(
        x=round(margin_x / width, 4),
        y=round(y / height, 4),
        width=round((width - 2 * margin_x) / width, 4),
        height=round(46.0 / height, 4),
    )
    y += 56
    draw.text(
        (margin_x, y),
        f"Orvia Campus Notice - Page {page_idx}/{total_pages}",
        fill=(100, 106, 118),
        font=small_font,
    )
    y += 42

    max_chars = 66 if phone_photo_style else 74
    for zone_id, para in draft.paragraphs:
        start_y = y
        words = para.split()
        line = ""
        for word in words:
            cand = f"{line} {word}".strip()
            if len(cand) <= max_chars:
                line = cand
            else:
                draw.text((margin_x, y), line, fill=(24, 24, 24), font=body_font)
                y += 32
                line = word
        if line:
            draw.text((margin_x, y), line, fill=(24, 24, 24), font=body_font)
            y += 32
        zones[zone_id] = CitationZone(
            x=round(margin_x / width, 4),
            y=round(start_y / height, 4),
            width=round((width - 2 * margin_x) / width, 4),
            height=round(max(24.0, y - start_y) / height, 4),
        )
        y += 22

    if draft.table:
        tbl_start_y = y + 10
        row_h = 42
        col_widths = [int((width - 2 * margin_x) * f) for f in (0.24, 0.42, 0.34)]
        cur_y = tbl_start_y
        for r_idx, row in enumerate(draft.table):
            cur_x = margin_x
            row_fill = (232, 238, 247) if r_idx == 0 else (255, 255, 255)
            for c_idx, cell in enumerate(row[:3]):
                cw = col_widths[c_idx]
                draw.rectangle(
                    [cur_x, cur_y, cur_x + cw, cur_y + row_h],
                    fill=row_fill,
                    outline=(120, 128, 140),
                    width=2,
                )
                cell_font = bold_font if r_idx == 0 else small_font
                draw.text((cur_x + 10, cur_y + 10), cell[:34], fill=(20, 22, 28), font=cell_font)
                cur_x += cw
            cur_y += row_h
        zones["table"] = CitationZone(
            x=round(margin_x / width, 4),
            y=round(tbl_start_y / height, 4),
            width=round(sum(col_widths) / width, 4),
            height=round((cur_y - tbl_start_y) / height, 4),
        )
        y = cur_y + 24

    if draft.stamp:
        draw.rectangle(
            [margin_x, y + 12, margin_x + 360, y + 66],
            outline=(168, 42, 42),
            width=3,
        )
        draw.text((margin_x + 16, y + 26), draft.stamp, fill=(168, 42, 42), font=bold_font)

    # Subtle slight camera/scanner skew so #208 OCR benchmarks realistic geometry.
    angle = rng.uniform(-1.3, 1.3)
    rotated = sheet.rotate(angle, resample=Image.Resampling.BILINEAR, fillcolor=bg_color)
    return rotated, zones


def _render_scanned_pdf(
    out_path: Path,
    pages: list[_PageDraft],
    *,
    seed_base: int,
) -> list[CorpusDocumentPage]:
    # Export pure raster bitmap pages via Pillow so the PDF has ZERO /Font streams or text objects.
    bitmap_pages: list[Image.Image] = []
    rendered_pages: list[CorpusDocumentPage] = []
    for idx, draft in enumerate(pages, start=1):
        img, zones = _draw_page_bitmap(
            draft,
            width=1240,
            height=1754,
            page_idx=idx,
            total_pages=len(pages),
            seed=seed_base + idx,
            phone_photo_style=False,
        )
        bitmap_pages.append(img.convert("RGB"))

        all_texts = [draft.title, *(p for _, p in draft.paragraphs)]
        tables_list: list[list[list[str]]] = []
        if draft.table:
            tables_list.append(draft.table)
            all_texts.extend(" | ".join(r) for r in draft.table)
        if draft.stamp:
            all_texts.append(draft.stamp)

        rendered_pages.append(
            CorpusDocumentPage(
                page_or_image_id=f"page-{idx}",
                page_number=idx,
                text="\n".join(all_texts),
                tables=tables_list,
                expected_zone_boxes=zones,
            )
        )
    first, rest = bitmap_pages[0], bitmap_pages[1:]
    first.save(
        out_path,
        "PDF",
        resolution=150.0,
        save_all=bool(rest),
        append_images=rest,
    )
    return rendered_pages


def _render_photo_image(
    out_path: Path,
    fmt: Literal["jpeg", "png", "heic"],
    draft: _PageDraft,
    *,
    seed: int,
) -> list[CorpusDocumentPage]:
    img, zones = _draw_page_bitmap(
        draft,
        width=1200,
        height=1600,
        page_idx=1,
        total_pages=1,
        seed=seed,
        phone_photo_style=True,
    )
    if fmt == "jpeg":
        img.save(out_path, format="JPEG", quality=88)
    elif fmt == "png":
        img.save(out_path, format="PNG")
    else:
        heif_file = heif_from_pillow(img)
        heif_file.save(str(out_path), quality=88)

    all_texts = [draft.title, *(p for _, p in draft.paragraphs)]
    tables_list: list[list[list[str]]] = []
    if draft.table:
        tables_list.append(draft.table)
        all_texts.extend(" | ".join(r) for r in draft.table)
    if draft.stamp:
        all_texts.append(draft.stamp)

    return [
        CorpusDocumentPage(
            page_or_image_id="image-1",
            page_number=1,
            text="\n".join(all_texts),
            tables=tables_list,
            expected_zone_boxes=zones,
        )
    ]


def _blueprints() -> list[_DocBlueprint]:
    school_rule = [AccessRuleSnapshot(type="school", target_id=SCHOOL_MAIN)]
    group_rule = [AccessRuleSnapshot(type="group", target_id=GROUP_ROBOTICS)]
    role_staff_rule = [AccessRuleSnapshot(type="role", target_id=_det_uuid("role:staff"))]

    return [
        # --- 8 Native PDFs ---
        _DocBlueprint(
            key="doc_fr_reglement",
            filename="doc_fr_reglement_interieur.pdf",
            format="native_pdf",
            mime_type="application/pdf",
            language="fr",
            title="Règlement Intérieur Académie Orvia 2026-2027",
            space_id=SPACE_FR_ADMIN,
            access_scenario="school",
            access_rules=school_rule,
            deleted=False,
            pages=[
                _PageDraft(
                    title="Chapitre 1 : Assiduité et Ponctualité",
                    paragraphs=[
                        (
                            "p1_a",
                            "Code officiel du règlement : CODE-REG-2026. Tout étudiant arrivant "
                            "avec plus de 15 minutes de retard doit se présenter au secrétariat "
                            "pédagogique avant d'entrer en salle.",
                        ),
                        (
                            "p1_b",
                            "Trois absences non justifiées sur un même semestre déclenchent une "
                            "convocation devant la commission de suivi pédagogique dans un délai "
                            "de 5 jours ouvrés.",
                        ),
                    ],
                ),
                _PageDraft(
                    title="Chapitre 2 : Discipline et Téléphones Mobiles",
                    paragraphs=[
                        (
                            "p2_a",
                            "Les téléphones portables doivent rester en mode silencieux pendant "
                            "les cours magistraux et éteints dans les salles d'examen.",
                        ),
                    ],
                    table=[
                        ["Niveau", "Motif principal", "Mesure disciplinaire"],
                        ["Niveau 1", "Retards répétés (>= 3)", "Avertissement écrit simple"],
                        ["Niveau 2", "Usage téléphone en examen", "Exclusion temporaire 3 jours"],
                        ["Niveau 3", "Fraude documentaire avérée", "Conseil de discipline"],
                    ],
                ),
                _PageDraft(
                    title="Chapitre 3 : Sécurité Générale sur le Campus",
                    paragraphs=[
                        (
                            "p3_a",
                            "En cas d'alarme générale, les étudiants évacuent vers le point de "
                            "rassemblement Esplanade Sud-A en laissant les ascenseurs bloqués.",
                        ),
                    ],
                ),
            ],
        ),
        _DocBlueprint(
            key="doc_fr_tarifs",
            filename="doc_fr_tarifs_scolarite.pdf",
            format="native_pdf",
            mime_type="application/pdf",
            language="fr",
            title="Grille des Frais de Scolarité et Bourses 2026",
            space_id=SPACE_FR_ADMIN,
            access_scenario="school",
            access_rules=school_rule,
            deleted=False,
            pages=[
                _PageDraft(
                    title="Article 1 : Barème Annuel des Droits d'Inscription",
                    paragraphs=[
                        (
                            "p1_a",
                            "Référence tarifaire comptable : REF-FIN-104. Les droits annuels "
                            "couvrent l'accès aux bibliothèques, aux laboratoires numériques "
                            "et aux examens semestriels.",
                        ),
                        (
                            "p1_b",
                            "Le paiement fractionné en deux versements s'effectue le 15 septembre "
                            "et le 10 janvier sans frais de dossier supplémentaires.",
                        ),
                    ],
                    table=[
                        ["Cycle", "Montant annuel (EUR)", "Réduction boursier"],
                        ["Cycle Préparatoire A", "4200 EUR", "35% de réduction"],
                        ["Cycle Ingénieur B", "5600 EUR", "35% de réduction"],
                        ["Cycle Master Spécialisé C", "6400 EUR", "25% de réduction"],
                    ],
                ),
                _PageDraft(
                    title="Article 2 : Remboursement et Désistement",
                    paragraphs=[
                        (
                            "p2_a",
                            "Une annulation déposée avant le 31 août ouvre droit au remboursement "
                            "de 90% de l'acompte initial sous 21 jours ouvrés.",
                        ),
                    ],
                ),
            ],
        ),
        _DocBlueprint(
            key="doc_fr_examens",
            filename="doc_fr_calendrier_examens.pdf",
            format="native_pdf",
            mime_type="application/pdf",
            language="fr",
            title="Calendrier des Examens et Jurys Semestriels",
            space_id=SPACE_FR_ADMIN,
            access_scenario="school",
            access_rules=school_rule,
            deleted=False,
            pages=[
                _PageDraft(
                    title="Section 1 : Procédures et Matériel Autorisé",
                    paragraphs=[
                        (
                            "p1_a",
                            "Code de procédure : EXAM-PROC-09. Les demandes de révision de note "
                            "doivent être déposées dans un délai maximal de 72 heures après la "
                            "publication des résultats officiels.",
                        ),
                        (
                            "p1_b",
                            "Seules les calculatrices scientifiques non programmables CASIO FX-92 "
                            "et TI-Collège Plus sont autorisées en salle d'épreuve écrite.",
                        ),
                    ],
                ),
                _PageDraft(
                    title="Section 2 : Planning des Sessions par Bâtiment",
                    paragraphs=[
                        (
                            "p2_a",
                            "Les portes des amphithéâtres ferment 10 minutes avant l'heure "
                            "d'ouverture officielle des sujets.",
                        ),
                    ],
                    table=[
                        ["Session", "Période officielle", "Bâtiment principal"],
                        ["Partiels S1", "12 au 20 décembre 2026", "Amphithéâtre Volta"],
                        ["Partiels S2", "18 au 26 mai 2027", "Amphithéâtre Curie"],
                        ["Rattrapages", "23 au 28 juin 2027", "Salles E-101 à E-108"],
                    ],
                ),
            ],
        ),
        _DocBlueprint(
            key="doc_fr_charte_it",
            filename="doc_fr_charte_informatique.pdf",
            format="native_pdf",
            mime_type="application/pdf",
            language="fr",
            title="Charte Informatique et Réseau Campus",
            space_id=SPACE_FR_ADMIN,
            access_scenario="role",
            access_rules=role_staff_rule,
            deleted=False,
            pages=[
                _PageDraft(
                    title="1. Accès Wi-Fi, Comptes et Mots de Passe",
                    paragraphs=[
                        (
                            "p1_a",
                            "Identifiant VLAN campus étudiant : WIFI-ETU-2026. Chaque utilisateur "
                            "renouvelle son mot de passe institutionnel tous les 90 jours "
                            "avec au minimum 14 caractères.",
                        ),
                        (
                            "p1_b",
                            "L'accès aux stations de calcul GPU en salle S-404 est limité à "
                            "4 heures par jour sur réservation préalable.",
                        ),
                    ],
                ),
                _PageDraft(
                    title="2. Horaires des Salles Machines",
                    paragraphs=[
                        (
                            "p2_a",
                            "Les laboratoires informatiques sont ouverts de 07h30 à 21h00 du "
                            "lundi au samedi avec fermeture automatique des sessions après "
                            "15 minutes d'inactivité.",
                        ),
                    ],
                ),
            ],
        ),
        _DocBlueprint(
            key="doc_en_handbook",
            filename="doc_en_academic_handbook.pdf",
            format="native_pdf",
            mime_type="application/pdf",
            language="en",
            title="Orvia Academy Academic & Engineering Handbook",
            space_id=SPACE_EN_ACAD,
            access_scenario="school",
            access_rules=school_rule,
            deleted=False,
            pages=[
                _PageDraft(
                    title="Section 1: Degree Progression & Credits",
                    paragraphs=[
                        (
                            "p1_a",
                            "Reference standard: POL-AI-402. Students must validate 60 ECTS "
                            "credits per academic year to progress unconditionally to the next "
                            "engineering level.",
                        ),
                        (
                            "p1_b",
                            "Every core module requires a minimum overall grade of 10.0/20 "
                            "and at least 50% in continuous practical laboratory work.",
                        ),
                    ],
                ),
                _PageDraft(
                    title="Section 2: Internship & Capstone Requirements",
                    paragraphs=[
                        (
                            "p2_a",
                            "Engineering candidates complete a mandatory industry internship of "
                            "at least 16 consecutive weeks during their final year.",
                        ),
                    ],
                    table=[
                        ["Academic Milestone", "Minimum Target", "Audit Window"],
                        ["Annual Credit Load", "60 ECTS passed", "June Board"],
                        ["Core Lab Hurdle", "50% continuous score", "Per Semester"],
                        ["Final Internship", "16 consecutive weeks", "Feb - Aug"],
                    ],
                ),
                _PageDraft(
                    title="Section 3: Generative AI Citation Policy",
                    paragraphs=[
                        (
                            "p3_a",
                            "Uncited synthetic text in graded reports violates academic policy "
                            "POL-AI-402 and triggers mandatory oral verification before the jury.",
                        ),
                    ],
                ),
            ],
        ),
        _DocBlueprint(
            key="doc_en_lab_sop",
            filename="doc_en_safety_lab_sop.pdf",
            format="native_pdf",
            mime_type="application/pdf",
            language="en",
            title="Chemistry & Robotics Workshop Safety SOP",
            space_id=SPACE_RESTRICTED_GROUP,
            access_scenario="group",
            access_rules=group_rule,
            deleted=False,
            pages=[
                _PageDraft(
                    title="1. Mandatory Personal Protective Equipment",
                    paragraphs=[
                        (
                            "p1_a",
                            "Emergency safety shower shutoff valve is labeled V-204 near the "
                            "west corridor door. All workshop incidents must be logged within "
                            "30 minutes of occurrence.",
                        ),
                        (
                            "p1_b",
                            "Fume hoods must maintain a minimum face velocity of 0.50 m/s "
                            "prior to opening volatile solvent containers.",
                        ),
                    ],
                    table=[
                        ["Zone", "Required Equipment", "Standard Code"],
                        ["Chemical Bench", "Splash goggles & lab coat", "EN-166"],
                        ["Robotics Solder Bay", "ESD grounded wrist strap", "LAB-ESD-12"],
                        ["Laser Enclosure", "OD4 wavelength glasses", "EN-207"],
                    ],
                ),
                _PageDraft(
                    title="2. Hazardous Waste Isolation",
                    paragraphs=[
                        (
                            "p2_a",
                            "Halogenated solvents go exclusively into red HDPE drums stored "
                            "below 22 Celsius inside cabinet CAB-H2.",
                        ),
                    ],
                ),
            ],
        ),
        _DocBlueprint(
            key="doc_en_grants",
            filename="doc_en_scholarship_fellowship.pdf",
            format="native_pdf",
            mime_type="application/pdf",
            language="en",
            title="Merit Grants & Mobility Fellowship Guide",
            space_id=SPACE_EN_ACAD,
            access_scenario="school",
            access_rules=school_rule,
            deleted=False,
            pages=[
                _PageDraft(
                    title="Article 1: Eligibility & Monthly Stipend Caps",
                    paragraphs=[
                        (
                            "p1_a",
                            "Fellowship budget code: MOB-EU-88. Incoming exchange scholars with "
                            "a cumulative average of at least 14.5/20 qualify for the European "
                            "mobility stipend.",
                        ),
                        (
                            "p1_b",
                            "Monthly mobility stipends are capped at 650 EUR for up to 5 months "
                            "and require certified transcripts before 30 April.",
                        ),
                    ],
                ),
                _PageDraft(
                    title="Article 2: Disbursement Schedule",
                    paragraphs=[
                        (
                            "p2_a",
                            "70% of the awarded grant is wired upon arrival registration and the "
                            "remaining 30% after submitting the learning agreement certificate.",
                        ),
                    ],
                ),
            ],
        ),
        _DocBlueprint(
            key="doc_bi_exchange",
            filename="doc_bi_exchange_guide.pdf",
            format="native_pdf",
            mime_type="application/pdf",
            language="fr",
            title="Guide de Mobilité Internationale / Exchange Manual",
            space_id=SPACE_BI_OPS,
            access_scenario="school",
            access_rules=school_rule,
            deleted=False,
            pages=[
                _PageDraft(
                    title="1. Double Campus & Shuttle Rules (FR / EN)",
                    paragraphs=[
                        (
                            "p1_a",
                            "Le programme bilatéral relie le Campus Nord Lyon et le Campus Sud "
                            "Yaoundé avec reconnaissance automatique des crédits ECTS.",
                        ),
                        (
                            "p1_b",
                            "Inter-building electric shuttles depart every 20 minutes from "
                            "Main Gate East between 07:00 and 19:40 on class days.",
                        ),
                    ],
                    table=[
                        ["Campus", "Langue principale", "Code campus"],
                        ["Campus Nord Lyon", "Français (FR)", "CMP-LYON-01"],
                        ["Campus Sud Yaoundé", "Français / English", "CMP-YAO-02"],
                        ["Partner Exchange Hub", "English (EN)", "CMP-INT-03"],
                    ],
                ),
                _PageDraft(
                    title="2. Grade Equivalence Scale",
                    paragraphs=[
                        (
                            "p2_a",
                            "An ECTS grade A equals 16.0 to 20.0 on the Orvia French numeric "
                            "grading scale, while ECTS C maps to 12.0 to 13.9.",
                        ),
                    ],
                ),
            ],
        ),
        # --- 6 Scanned PDFs ---
        _DocBlueprint(
            key="scan_fr_inscription",
            filename="scan_fr_procedure_inscription.pdf",
            format="scanned_pdf",
            mime_type="application/pdf",
            language="fr",
            title="Procédure d'Inscription & Dossier Médical (Scan)",
            space_id=SPACE_FR_ADMIN,
            access_scenario="school",
            access_rules=school_rule,
            deleted=False,
            pages=[
                _PageDraft(
                    title="Dossier Administratif d'Inscription 2026",
                    paragraphs=[
                        (
                            "p1_a",
                            "Numéro de formulaire scanné : INS-SCAN-301. Le certificat médical "
                            "d'aptitude sportive doit être remis au plus tard le 10 octobre.",
                        ),
                        (
                            "p1_b",
                            "Le retrait de la carte d'accès magnétique s'effectue au guichet "
                            "B-102 sur présentation d'une pièce d'identité valide.",
                        ),
                    ],
                    table=[
                        ["Étape", "Pièce justificative", "Service récepteur"],
                        ["Étape 1", "Attestation assurance", "Scolarité Guichet A"],
                        ["Étape 2", "Certificat médical", "Infirmerie B-104"],
                        ["Étape 3", "Badge étudiant", "Bureau B-102"],
                    ],
                    stamp="VALIDATION INS-SCAN-301",
                ),
                _PageDraft(
                    title="Annexe : Pièces Complémentaires Boursiers",
                    paragraphs=[
                        (
                            "p2_a",
                            "Les étudiants boursiers joignent la notification conditionnelle "
                            "officielle avant le premier versement du 15 septembre.",
                        ),
                    ],
                ),
            ],
        ),
        _DocBlueprint(
            key="scan_fr_incendie",
            filename="scan_fr_securite_incendie.pdf",
            format="scanned_pdf",
            mime_type="application/pdf",
            language="fr",
            title="Consignes Évacuation Incendie Bâtiment C (Scan)",
            space_id=SPACE_FR_ADMIN,
            access_scenario="school",
            access_rules=school_rule,
            deleted=False,
            pages=[
                _PageDraft(
                    title="Plan d'Évacuation Bâtiment C",
                    paragraphs=[
                        (
                            "p1_a",
                            "Numéro d'urgence interne poste PC-Secours : ext. 4411. En cas de "
                            "sirène continue, rejoindre le Parking Nord Zone Z3.",
                        ),
                    ],
                    table=[
                        ["Étage", "Issue prioritaire", "Responsable zone"],
                        ["Rez-de-chaussée", "Sortie Est Jardin", "Chef d'équipe Nord"],
                        ["1er Étage", "Escalier Secours Ouest", "Surveillant C1"],
                        ["2e Étage", "Escalier Secours Nord", "Surveillant C2"],
                    ],
                    stamp="CONTROLE SECURITE ZONE Z3",
                ),
                _PageDraft(
                    title="Vérification Mensuelle des Extincteurs",
                    paragraphs=[
                        (
                            "p2_a",
                            "Les extincteurs à dioxyde de carbone CO2 de chaque couloir sont "
                            "contrôlés le premier lundi de chaque mois par l'équipe technique.",
                        ),
                    ],
                ),
            ],
        ),
        _DocBlueprint(
            key="scan_en_library",
            filename="scan_en_library_rules.pdf",
            format="scanned_pdf",
            mime_type="application/pdf",
            language="en",
            title="Central Library Borrowing & Archive Policy (Scan)",
            space_id=SPACE_EN_ACAD,
            access_scenario="school",
            access_rules=school_rule,
            deleted=False,
            pages=[
                _PageDraft(
                    title="Borrowing Quotas & Overdue Policy",
                    paragraphs=[
                        (
                            "p1_a",
                            "Library policy ID: LIB-707. Overdue printed volumes incur a daily "
                            "late fee of 0.50 EUR per item after a 48-hour grace period.",
                        ),
                    ],
                    table=[
                        ["Reader Role", "Loan Quota", "Loan Duration"],
                        ["Student", "5 books maximum", "14 days"],
                        ["Staff & Faculty", "12 books maximum", "30 days"],
                        ["Guest Visitor", "Reference only", "On-site room R-012"],
                    ],
                    stamp="APPROVED POLICY LIB-707",
                ),
                _PageDraft(
                    title="Quiet Archive Reading Room R-012",
                    paragraphs=[
                        (
                            "p2_a",
                            "Historical theses stored in Archive Room R-012 may not leave the "
                            "reading desks and require cotton gloves for bound manuscripts.",
                        ),
                    ],
                ),
            ],
        ),
        _DocBlueprint(
            key="scan_fr_stage",
            filename="scan_fr_note_stage_pfe.pdf",
            format="scanned_pdf",
            mime_type="application/pdf",
            language="fr",
            title="Note de Cadrage Stage de Fin d'Études (Scan)",
            space_id=SPACE_FR_ADMIN,
            access_scenario="deleted_later",
            access_rules=school_rule,
            deleted=True,
            pages=[
                _PageDraft(
                    title="Cahier des Charges Mémoire de Stage",
                    paragraphs=[
                        (
                            "p1_a",
                            "Code dossier confidentiel : PFE-CONF-22. Le mémoire rédigé "
                            "comprend entre 40 et 60 pages hors annexes techniques.",
                        ),
                        (
                            "p1_b",
                            "La date limite de dépôt numérique sur la plateforme est fixée au "
                            "15 juin à 18h00 précises.",
                        ),
                    ],
                    stamp="ARCHIVE PFE-CONF-22",
                ),
                _PageDraft(
                    title="Composition du Jury de Soutenance",
                    paragraphs=[
                        (
                            "p2_a",
                            "Le jury de soutenance réunit exactement 3 membres : le tuteur "
                            "académique, le maître de stage entreprise et un rapporteur externe.",
                        ),
                    ],
                ),
            ],
        ),
        _DocBlueprint(
            key="scan_en_equipment",
            filename="scan_en_equipment_checkout.pdf",
            format="scanned_pdf",
            mime_type="application/pdf",
            language="en",
            title="Media & Field Kit Loan Form (Scan)",
            space_id=SPACE_EN_ACAD,
            access_scenario="draft",
            access_rules=[],
            deleted=False,
            pages=[
                _PageDraft(
                    title="Field Instrument Checkout Register",
                    paragraphs=[
                        (
                            "p1_a",
                            "Draft inventory rule: thermal camera kit CAM-IR-09 and acoustic "
                            "decibel meter SPL-210 must return to locker room K-05 before 17:30.",
                        ),
                    ],
                    table=[
                        ["Kit Code", "Instrument", "Same-Day Cutoff"],
                        ["CAM-IR-09", "Thermal Camera", "17:30 locker K-05"],
                        ["SPL-210", "Acoustic Meter", "17:30 locker K-05"],
                    ],
                    stamp="INTERNAL DRAFT ONLY",
                ),
            ],
        ),
        _DocBlueprint(
            key="scan_fr_transport",
            filename="scan_fr_reglement_transport.pdf",
            format="scanned_pdf",
            mime_type="application/pdf",
            language="fr",
            title="Règlement Navettes Inter-Campus (Scan)",
            space_id=SPACE_BI_OPS,
            access_scenario="school",
            access_rules=school_rule,
            deleted=False,
            pages=[
                _PageDraft(
                    title="Horaires & Conditions d'Accès Navettes",
                    paragraphs=[
                        (
                            "p1_a",
                            "Code abonnement annuel : NAV-ORV-55. Chaque passager est limité "
                            "à un bagage à main de 15 kg maximum dans la soute cabine.",
                        ),
                    ],
                    table=[
                        ["Ligne", "Premier départ", "Dernier départ"],
                        ["Navette N1 Express", "07:15 Gare Centrale", "18:30 Campus Nord"],
                        ["Navette N2 Sud", "08:00 Pôle Sud", "19:15 Résidence B"],
                    ],
                    stamp="REGLEMENT NAV-ORV-55",
                ),
            ],
        ),
        # --- 6 Phone Photos: 2 JPEG, 2 PNG, 2 HEIC ---
        _DocBlueprint(
            key="photo_fr_cantina_jpg",
            filename="photo_fr_affiche_cantina.jpg",
            format="jpeg",
            mime_type="image/jpeg",
            language="fr",
            title="Menu & Allergènes Restaurant Universitaire (Photo JPEG)",
            space_id=SPACE_FR_ADMIN,
            access_scenario="school",
            access_rules=school_rule,
            deleted=False,
            pages=[
                _PageDraft(
                    title="Affichage Restaurant Universitaire 2026",
                    paragraphs=[
                        (
                            "p1_a",
                            "Tarif repas complet : 3.30 EUR standard et 1.00 EUR pour les "
                            "étudiants boursiers. Service continu de 11:30 à 14:15.",
                        ),
                    ],
                    table=[
                        ["Jour", "Plat principal", "Allergènes signalés"],
                        ["Lundi", "Poulet rôti & riz", "Aucun allergène majeur"],
                        ["Mercredi", "Lasagnes végétales", "Gluten, Lactose"],
                        ["Vendredi", "Sauté tofu cacahuètes", "Arachides, Soja"],
                    ],
                    stamp="TARIF BOURSIER 1.00 EUR",
                ),
            ],
        ),
        _DocBlueprint(
            key="photo_fr_jury_png",
            filename="photo_fr_tableau_notes.png",
            format="png",
            mime_type="image/png",
            language="fr",
            title="Barème Jurys & Compensation Semestrielle (Photo PNG)",
            space_id=SPACE_FR_ADMIN,
            access_scenario="school",
            access_rules=school_rule,
            deleted=False,
            pages=[
                _PageDraft(
                    title="Barème Officiel des Mentions - JURY-2026-S1",
                    paragraphs=[
                        (
                            "p1_a",
                            "Code délibération : JURY-2026-S1. La compensation entre unités "
                            "d'enseignement s'applique si aucune note n'est inférieure à 9.0/20.",
                        ),
                    ],
                    table=[
                        ["Mention", "Moyenne minimale", "Observation jury"],
                        ["Très Bien", ">= 16.0/20", "Félicitations académiques"],
                        ["Bien", "14.0 à 15.9/20", "Tableau d'honneur"],
                        ["Assez Bien", "12.0 à 13.9/20", "Validation directe"],
                    ],
                ),
            ],
        ),
        _DocBlueprint(
            key="photo_en_workshop_jpg",
            filename="photo_en_workshop_notice.jpg",
            format="jpeg",
            mime_type="image/jpeg",
            language="en",
            title="3D Printer & CNC Reservation Poster (Photo JPEG)",
            space_id=SPACE_RESTRICTED_GROUP,
            access_scenario="group",
            access_rules=group_rule,
            deleted=False,
            pages=[
                _PageDraft(
                    title="FabLab 3D Printer & CNC Rules - CNC-LOCK-04",
                    paragraphs=[
                        (
                            "p1_a",
                            "Interlock override code: CNC-LOCK-04. Standard unattended print "
                            "jobs are capped at 6 hours using 1.75 mm PLA filament at 210 Celsius.",
                        ),
                    ],
                    table=[
                        ["Machine", "Material / Limit", "Safety Interlock"],
                        ["Prusa MK4 Array", "1.75 mm PLA / 210 C", "Max 6 hours run"],
                        ["Bantam CNC Mill", "Aluminum 6061 max", "CNC-LOCK-04 shield"],
                    ],
                ),
            ],
        ),
        _DocBlueprint(
            key="photo_en_clinic_png",
            filename="photo_en_clinic_hours.png",
            format="png",
            mime_type="image/png",
            language="en",
            title="Campus Health & Counseling Annex Hours (Photo PNG)",
            space_id=SPACE_EN_ACAD,
            access_scenario="school",
            access_rules=school_rule,
            deleted=False,
            pages=[
                _PageDraft(
                    title="Health Annex Schedule - MED-ANON-19",
                    paragraphs=[
                        (
                            "p1_a",
                            "Confidential triage code: MED-ANON-19. Nurse triage runs daily "
                            "08:00 to 17:00; urgent internal line is ext. 9110.",
                        ),
                        (
                            "p1_b",
                            "Psychologist counseling consultations operate Tuesdays and Thursdays "
                            "between 13:30 and 18:00 by anonymous desk ticket.",
                        ),
                    ],
                ),
            ],
        ),
        _DocBlueprint(
            key="photo_fr_bib_heic",
            filename="photo_fr_avis_bibliotheque.heic",
            format="heic",
            mime_type="image/heic",
            language="fr",
            title="Avis Fermeture Exceptionnelle & Prêt Été (Photo HEIC)",
            space_id=SPACE_FR_ADMIN,
            access_scenario="school",
            access_rules=school_rule,
            deleted=False,
            pages=[
                _PageDraft(
                    title="Avis Bibliothèque - Inventaire d'Août (BIB-ETE-81)",
                    paragraphs=[
                        (
                            "p1_a",
                            "Code avis : BIB-ETE-81. La bibliothèque fermera pour inventaire "
                            "annuel du 24 au 28 août inclus. Les prêts estivaux sont prolongés "
                            "automatiquement jusqu'au 15 septembre.",
                        ),
                        (
                            "p1_b",
                            "Une boîte de retour automatique reste accessible 24h/24 devant la "
                            "Porte B côté parvis principal.",
                        ),
                    ],
                    stamp="OUVERT BOITE PORTE B",
                ),
            ],
        ),
        _DocBlueprint(
            key="photo_en_server_heic",
            filename="photo_en_server_room_access.heic",
            format="heic",
            mime_type="image/heic",
            language="en",
            title="Server Rack & Sandbox Access Notice (Photo HEIC)",
            space_id=SPACE_FR_ADMIN,
            access_scenario="role",
            access_rules=role_staff_rule,
            deleted=False,
            pages=[
                _PageDraft(
                    title="Server Room Entry Rules - SEC-LVL-3",
                    paragraphs=[
                        (
                            "p1_a",
                            "Minimum clearance required: SEC-LVL-3 badge. External vendors "
                            "must maintain a physical staff escort at all times inside Rack Bay A.",
                        ),
                        (
                            "p1_b",
                            "Cold-aisle temperature must remain between 18 C and 24 C; scheduled "
                            "maintenance occurs Sundays from 02:00 to 05:00 UTC.",
                        ),
                    ],
                    stamp="CLEARANCE SEC-LVL-3",
                ),
            ],
        ),
    ]


def _build_questions(docs_by_key: dict[str, CorpusDocumentSpec]) -> list[CorpusQuestion]:
    def cit(
        key: str,
        page_id: str,
        excerpt: str,
        zone_key: str | None = "p1_a",
    ) -> list[ExpectedCitation]:
        d = docs_by_key[key]
        page_map = {p.page_or_image_id: p for p in d.pages}
        p_obj = page_map[page_id]
        zone = p_obj.expected_zone_boxes.get(zone_key) if zone_key else None
        return [
            ExpectedCitation(
                document_id=d.document_id,
                filename=d.filename,
                page_or_image_id=page_id,
                expected_excerpt=excerpt,
                expected_zone_hint=zone,
            )
        ]

    # 80 questions covering all 7 categories, French & English, cross-language, and all §9 criteria.
    raw_specs: list[
        tuple[
            str,
            LanguageCode,
            QuestionCategory,
            QuestionDifficulty,
            str,
            list[ExpectedCitation],
            list[AcceptanceCriterion],
        ]
    ] = [
        # --- 1. Easy lookups (16) ---
        (
            "Quel est le seuil de retard à partir duquel il faut passer au secrétariat ?",
            "fr",
            "easy_lookup",
            "easy",
            "Plus de 15 minutes de retard.",
            cit("doc_fr_reglement", "page-1", "plus de 15 minutes de retard", "p1_a"),
            ["ac_2_grounded_citation", "ac_4_page_zone_highlight"],
        ),
        (
            "Combien d'absences non justifiées entraînent une convocation pédagogique ?",
            "fr",
            "easy_lookup",
            "easy",
            "Trois absences non justifiées sur un même semestre.",
            cit("doc_fr_reglement", "page-1", "Trois absences non justifiées", "p1_b"),
            ["ac_2_grounded_citation"],
        ),
        (
            "Vers quel endroit faut-il évacuer en cas d'alarme générale ?",
            "fr",
            "easy_lookup",
            "easy",
            "Vers le point de rassemblement Esplanade Sud-A.",
            cit("doc_fr_reglement", "page-3", "Esplanade Sud-A", "p3_a"),
            ["ac_2_grounded_citation", "ac_5_offline_sync_bundle"],
        ),
        (
            "Quelles sont les deux dates du paiement fractionné des frais de scolarité ?",
            "fr",
            "easy_lookup",
            "easy",
            "Le 15 septembre et le 10 janvier.",
            cit("doc_fr_tarifs", "page-1", "15 septembre et le 10 janvier", "p1_b"),
            ["ac_2_grounded_citation", "ac_5_offline_sync_bundle"],
        ),
        (
            "Quel est le pourcentage de remboursement en cas d'annulation avant le 31 août ?",
            "fr",
            "easy_lookup",
            "easy",
            "90% de l'acompte initial remboursé sous 21 jours ouvrés.",
            cit("doc_fr_tarifs", "page-2", "remboursement de 90%", "p2_a"),
            ["ac_2_grounded_citation"],
        ),
        (
            "Quelles calculatrices sont autorisées pendant les examens écrits ?",
            "fr",
            "easy_lookup",
            "easy",
            "Les modèles non programmables CASIO FX-92 et TI-Collège Plus.",
            cit("doc_fr_examens", "page-1", "CASIO FX-92 et TI-Collège Plus", "p1_b"),
            ["ac_2_grounded_citation"],
        ),
        (
            "Combien de temps avant l'épreuve ferment les portes des amphithéâtres ?",
            "fr",
            "easy_lookup",
            "easy",
            "10 minutes avant l'ouverture officielle des sujets.",
            cit("doc_fr_examens", "page-2", "10 minutes avant", "p2_a"),
            ["ac_2_grounded_citation"],
        ),
        (
            "Quels sont les horaires d'ouverture des laboratoires informatiques ?",
            "fr",
            "easy_lookup",
            "easy",
            "De 07h30 à 21h00 du lundi au samedi.",
            cit("doc_fr_charte_it", "page-2", "07h30 à 21h00", "p2_a"),
            ["ac_2_grounded_citation"],
        ),
        (
            "Quelle est la durée maximale quotidienne sur les stations GPU S-404 ?",
            "fr",
            "easy_lookup",
            "easy",
            "4 heures par jour sur réservation.",
            cit("doc_fr_charte_it", "page-1", "4 heures par jour", "p1_b"),
            ["ac_2_grounded_citation"],
        ),
        (
            "How many ECTS credits must a student pass each year?",
            "en",
            "easy_lookup",
            "easy",
            "60 ECTS credits per academic year.",
            cit("doc_en_handbook", "page-1", "validate 60 ECTS credits", "p1_a"),
            ["ac_2_grounded_citation", "ac_5_offline_sync_bundle"],
        ),
        (
            "What is the minimum internship length in the final year?",
            "en",
            "easy_lookup",
            "easy",
            "At least 16 consecutive weeks.",
            cit("doc_en_handbook", "page-2", "16 consecutive weeks", "p2_a"),
            ["ac_2_grounded_citation"],
        ),
        (
            "What happens to uncited synthetic text in graded reports?",
            "en",
            "easy_lookup",
            "easy",
            "It violates POL-AI-402 and triggers mandatory oral verification.",
            cit("doc_en_handbook", "page-3", "triggers mandatory oral verification", "p3_a"),
            ["ac_2_grounded_citation"],
        ),
        (
            "Where should halogenated solvents be disposed in the workshop?",
            "en",
            "easy_lookup",
            "easy",
            "In red HDPE drums inside cabinet CAB-H2 below 22 Celsius.",
            cit("doc_en_lab_sop", "page-2", "red HDPE drums", "p2_a"),
            ["ac_2_grounded_citation"],
        ),
        (
            "How often do inter-building electric shuttles depart?",
            "en",
            "easy_lookup",
            "easy",
            "Every 20 minutes from Main Gate East between 07:00 and 19:40.",
            cit("doc_bi_exchange", "page-1", "every 20 minutes", "p1_b"),
            ["ac_2_grounded_citation"],
        ),
        (
            "What percentage of a mobility grant is wired upon arrival?",
            "en",
            "easy_lookup",
            "easy",
            "70% upon arrival registration and 30% after learning agreement proof.",
            cit("doc_en_grants", "page-2", "70% of the awarded grant", "p2_a"),
            ["ac_2_grounded_citation"],
        ),
        (
            "Which Orvia grading range corresponds to an ECTS grade C?",
            "en",
            "easy_lookup",
            "easy",
            "12.0 to 13.9 on the Orvia scale.",
            cit("doc_bi_exchange", "page-2", "12.0 to 13.9", "p2_a"),
            ["ac_2_grounded_citation"],
        ),
        # --- 2. Multi-sentence reasoning (10) ---
        (
            (
                "Comment se déroulent l'inscription, le retrait du badge et la remise du "
                "certificat médical ?"
            ),
            "fr",
            "multi_sentence",
            "medium",
            (
                "Il faut déposer le certificat médical avant le 10 octobre à l'infirmerie "
                "B-104 et retirer son badge au guichet B-102."
            ),
            cit("scan_fr_inscription", "page-1", "10 octobre", "p1_a"),
            ["ac_1_import_formats", "ac_2_grounded_citation"],
        ),
        (
            "Quelles règles s'appliquent aux téléphones en cours et en examen ?",
            "fr",
            "multi_sentence",
            "medium",
            (
                "Ils restent en mode silencieux en cours et éteints en examen ; leur usage en "
                "examen entraîne 3 jours d'exclusion."
            ),
            cit("doc_fr_reglement", "page-2", "mode silencieux", "p2_a"),
            ["ac_2_grounded_citation", "ac_4_page_zone_highlight"],
        ),
        (
            (
                "Explain the minimum grade and practical lab requirement to pass a core "
                "engineering module."
            ),
            "en",
            "multi_sentence",
            "medium",
            (
                "A student needs at least 10.0/20 overall and 50% in continuous practical "
                "laboratory work."
            ),
            cit("doc_en_handbook", "page-1", "10.0/20 and at least 50%", "p1_b"),
            ["ac_2_grounded_citation", "ac_4_page_zone_highlight"],
        ),
        (
            "Comment sont versées les bourses de mobilité et quel est le plafond mensuel ?",
            "fr",
            "multi_sentence",
            "hard",
            (
                "La bourse est plafonnée à 650 EUR/mois sur 5 mois maximum, versée à 70% à "
                "l'arrivée puis 30% après attestation."
            ),
            cit("doc_en_grants", "page-1", "capped at 650 EUR", "p1_a"),
            ["ac_2_grounded_citation"],
        ),
        (
            (
                "Quelles sont les conditions de renouvellement de mot de passe et "
                "d'inactivité sur les postes ?"
            ),
            "fr",
            "multi_sentence",
            "medium",
            (
                "Renouvellement tous les 90 jours avec au moins 14 caractères et déconnexion "
                "après 15 minutes d'inactivité."
            ),
            cit("doc_fr_charte_it", "page-1", "tous les 90 jours", "p1_a"),
            ["ac_2_grounded_citation"],
        ),
        (
            (
                "What safety steps apply before opening volatile solvents and during workshop "
                "incidents?"
            ),
            "en",
            "multi_sentence",
            "medium",
            (
                "Check fume hood velocity >= 0.50 m/s, use safety shower valve V-204 if "
                "needed, and log incidents within 30 minutes."
            ),
            cit("doc_en_lab_sop", "page-1", "0.50 m/s", "p1_a"),
            ["ac_2_grounded_citation"],
        ),
        (
            "Quels sont les campus reliés par le programme bilatéral et leurs langues ?",
            "fr",
            "multi_sentence",
            "medium",
            "Campus Nord Lyon (français) et Campus Sud Yaoundé (français/anglais).",
            cit("doc_bi_exchange", "page-1", "Campus Nord Lyon", "p1_a"),
            ["ac_2_grounded_citation"],
        ),
        (
            (
                "How do overdue library fines and borrowing durations differ between students "
                "and staff?"
            ),
            "en",
            "multi_sentence",
            "medium",
            (
                "Students borrow 5 books for 14 days and staff 12 books for 30 days; fines "
                "are 0.50 EUR/day after 48 hours grace."
            ),
            cit("scan_en_library", "page-1", "0.50 EUR per item", "p1_a"),
            ["ac_2_grounded_citation", "ac_4_page_zone_highlight"],
        ),
        (
            "Que prévoit la note PFE sur la longueur du rapport et le jury ?",
            "fr",
            "multi_sentence",
            "hard",
            "Le rapport compte 40 à 60 pages hors annexes et est évalué par un jury de 3 membres.",
            cit("scan_fr_stage", "page-1", "40 et 60 pages", "p1_a"),
            ["ac_6_deleted_source_excluded"],
        ),
        (
            "How must external vendors enter Server Room Rack Bay A and when does maintenance run?",
            "en",
            "multi_sentence",
            "medium",
            (
                "External vendors need a SEC-LVL-3 escort inside Rack Bay A; maintenance "
                "happens Sundays 02:00-05:00 UTC."
            ),
            cit("photo_en_server_heic", "image-1", "SEC-LVL-3", "p1_a"),
            ["ac_1_import_formats", "ac_2_grounded_citation"],
        ),
        # --- 3. Cross-language (10: FR question -> EN source & EN question -> FR source) ---
        (
            "Quel est le niveau minimal de moyenne générale exigé pour la bourse MOB-EU-88 ?",
            "fr",
            "cross_language",
            "medium",
            "Une moyenne cumulative d'au moins 14.5/20 et les relevés avant le 30 avril.",
            cit("doc_en_grants", "page-1", "at least 14.5/20", "p1_a"),
            ["ac_2_grounded_citation"],
        ),
        (
            "Dans quel délai un incident en atelier chimie doit-il être déclaré ?",
            "fr",
            "cross_language",
            "easy",
            "Dans un délai maximal de 30 minutes après l'incident.",
            cit("doc_en_lab_sop", "page-1", "within 30 minutes", "p1_a"),
            ["ac_2_grounded_citation"],
        ),
        (
            "Combien de livres un étudiant peut-il emprunter à la bibliothèque centrale ?",
            "fr",
            "cross_language",
            "medium",
            "5 livres maximum pour une durée de 14 jours.",
            cit("scan_en_library", "page-1", "5 books maximum", "table"),
            ["ac_1_import_formats", "ac_4_page_zone_highlight"],
        ),
        (
            "Quels équipements doivent revenir avant 17h30 au casier K-05 ?",
            "fr",
            "cross_language",
            "medium",
            "La caméra thermique CAM-IR-09 et le sonomètre SPL-210.",
            cit("scan_en_equipment", "page-1", "CAM-IR-09", "p1_a"),
            ["ac_2_grounded_citation"],
        ),
        (
            "Quels sont les horaires du psychologue à l'annexe santé ?",
            "fr",
            "cross_language",
            "easy",
            "Les mardis et jeudis de 13h30 à 18h00 sur ticket anonyme.",
            cit("photo_en_clinic_png", "image-1", "Tuesdays and Thursdays", "p1_b"),
            ["ac_1_import_formats", "ac_2_grounded_citation"],
        ),
        (
            "What is the appeal deadline after official exam results are published?",
            "en",
            "cross_language",
            "easy",
            "Within 72 hours under procedure EXAM-PROC-09.",
            cit("doc_fr_examens", "page-1", "72 heures", "p1_a"),
            ["ac_2_grounded_citation", "ac_5_offline_sync_bundle"],
        ),
        (
            (
                "What annual tuition fee applies to Engineering Cycle B and what reduction do "
                "scholarship holders get?"
            ),
            "en",
            "cross_language",
            "medium",
            "5600 EUR annual fee with a 35% scholarship reduction.",
            cit("doc_fr_tarifs", "page-1", "5600 EUR", "table"),
            ["ac_2_grounded_citation", "ac_4_page_zone_highlight"],
        ),
        (
            "What is the internal fire emergency phone extension in Building C?",
            "en",
            "cross_language",
            "easy",
            "PC-Secours ext. 4411, evacuating to Parking Nord Zone Z3.",
            cit("scan_fr_incendie", "page-1", "ext. 4411", "p1_a"),
            ["ac_1_import_formats", "ac_2_grounded_citation"],
        ),
        (
            "When does the summer library inventory closure take place and where is the book drop?",
            "en",
            "cross_language",
            "medium",
            "Closed August 24 to 28; automated book drop stays open 24/7 at Porte B.",
            cit("photo_fr_bib_heic", "image-1", "24 au 28 août", "p1_a"),
            ["ac_1_import_formats", "ac_2_grounded_citation"],
        ),
        (
            "What is the maximum luggage weight allowed on inter-campus shuttles?",
            "en",
            "cross_language",
            "easy",
            "15 kg maximum per passenger under NAV-ORV-55.",
            cit("scan_fr_transport", "page-1", "15 kg maximum", "p1_a"),
            ["ac_2_grounded_citation"],
        ),
        # --- 4. Exact codes & numbers (12) ---
        (
            "Quel est le code officiel du règlement intérieur 2026-2027 ?",
            "fr",
            "exact_code_number",
            "easy",
            "CODE-REG-2026.",
            cit("doc_fr_reglement", "page-1", "CODE-REG-2026", "p1_a"),
            ["ac_2_grounded_citation", "ac_4_page_zone_highlight"],
        ),
        (
            "Quelle est la référence comptable des tarifs de scolarité ?",
            "fr",
            "exact_code_number",
            "easy",
            "REF-FIN-104.",
            cit("doc_fr_tarifs", "page-1", "REF-FIN-104", "p1_a"),
            ["ac_2_grounded_citation"],
        ),
        (
            "Quel est le code de la procédure de révision des notes d'examen ?",
            "fr",
            "exact_code_number",
            "easy",
            "EXAM-PROC-09.",
            cit("doc_fr_examens", "page-1", "EXAM-PROC-09", "p1_a"),
            ["ac_2_grounded_citation"],
        ),
        (
            "Quel identifiant VLAN est attribué au Wi-Fi étudiant du campus ?",
            "fr",
            "exact_code_number",
            "easy",
            "WIFI-ETU-2026.",
            cit("doc_fr_charte_it", "page-1", "WIFI-ETU-2026", "p1_a"),
            ["ac_2_grounded_citation"],
        ),
        (
            "Which policy code governs academic integrity and AI citations?",
            "en",
            "exact_code_number",
            "easy",
            "POL-AI-402.",
            cit("doc_en_handbook", "page-1", "POL-AI-402", "p1_a"),
            ["ac_2_grounded_citation"],
        ),
        (
            "What is the label on the chemical safety shower shutoff valve?",
            "en",
            "exact_code_number",
            "easy",
            "Valve V-204.",
            cit("doc_en_lab_sop", "page-1", "V-204", "p1_a"),
            ["ac_2_grounded_citation"],
        ),
        (
            "Which eyewear standard protects the laser enclosure in the workshop?",
            "en",
            "exact_code_number",
            "medium",
            "EN-207 OD4 wavelength glasses.",
            cit("doc_en_lab_sop", "page-1", "EN-207", "table"),
            ["ac_4_page_zone_highlight"],
        ),
        (
            "Quel est le code du formulaire d'inscription scanné ?",
            "fr",
            "exact_code_number",
            "easy",
            "INS-SCAN-301.",
            cit("scan_fr_inscription", "page-1", "INS-SCAN-301", "p1_a"),
            ["ac_1_import_formats"],
        ),
        (
            "Which interlock code protects the Bantam CNC Mill?",
            "en",
            "exact_code_number",
            "easy",
            "CNC-LOCK-04.",
            cit("photo_en_workshop_jpg", "image-1", "CNC-LOCK-04", "p1_a"),
            ["ac_1_import_formats", "ac_4_page_zone_highlight"],
        ),
        (
            "What confidential desk code is assigned to the Campus Health Annex?",
            "en",
            "exact_code_number",
            "easy",
            "MED-ANON-19 (emergency line ext. 9110).",
            cit("photo_en_clinic_png", "image-1", "MED-ANON-19", "p1_a"),
            ["ac_1_import_formats"],
        ),
        (
            "Quel est le code de délibération figurant sur le barème des jurys ?",
            "fr",
            "exact_code_number",
            "easy",
            "JURY-2026-S1.",
            cit("photo_fr_jury_png", "image-1", "JURY-2026-S1", "p1_a"),
            ["ac_1_import_formats"],
        ),
        (
            "Quel est le code de l'avis d'inventaire estival de la bibliothèque ?",
            "fr",
            "exact_code_number",
            "easy",
            "BIB-ETE-81.",
            cit("photo_fr_bib_heic", "image-1", "BIB-ETE-81", "p1_a"),
            ["ac_1_import_formats", "ac_5_offline_sync_bundle"],
        ),
        # --- 5. Tables (12) ---
        (
            "Quelle sanction correspond au Niveau 2 dans le tableau disciplinaire ?",
            "fr",
            "table",
            "easy",
            "Exclusion temporaire de 3 jours pour usage du téléphone en examen.",
            cit("doc_fr_reglement", "page-2", "Exclusion temporaire 3 jours", "table"),
            ["ac_4_page_zone_highlight"],
        ),
        (
            (
                "Quel est le montant annuel et le taux de réduction boursier pour le Cycle "
                "Master Spécialisé C ?"
            ),
            "fr",
            "table",
            "medium",
            "6400 EUR avec 25% de réduction boursier.",
            cit("doc_fr_tarifs", "page-1", "6400 EUR", "table"),
            ["ac_4_page_zone_highlight"],
        ),
        (
            "Où et quand ont lieu les partiels du Semestre 2 et les rattrapages ?",
            "fr",
            "table",
            "medium",
            (
                "Partiels S2 du 18 au 26 mai 2027 en Amphithéâtre Curie ; rattrapages du 23 "
                "au 28 juin 2027 en salles E-101 à E-108."
            ),
            cit("doc_fr_examens", "page-2", "Amphithéâtre Curie", "table"),
            ["ac_4_page_zone_highlight"],
        ),
        (
            "What PPE and standard code are required at the Robotics Solder Bay?",
            "en",
            "table",
            "medium",
            "ESD grounded wrist strap complying with standard LAB-ESD-12.",
            cit("doc_en_lab_sop", "page-1", "LAB-ESD-12", "table"),
            ["ac_4_page_zone_highlight"],
        ),
        (
            "Quel code campus correspond à Yaoundé et à Lyon ?",
            "fr",
            "table",
            "easy",
            "CMP-LYON-01 pour Campus Nord Lyon et CMP-YAO-02 pour Campus Sud Yaoundé.",
            cit("doc_bi_exchange", "page-1", "CMP-LYON-01", "table"),
            ["ac_4_page_zone_highlight"],
        ),
        (
            "À quel service faut-il remettre l'attestation d'assurance lors de l'étape 1 ?",
            "fr",
            "table",
            "medium",
            "À la Scolarité Guichet A.",
            cit("scan_fr_inscription", "page-1", "Scolarité Guichet A", "table"),
            ["ac_1_import_formats", "ac_4_page_zone_highlight"],
        ),
        (
            "Quelle est l'issue prioritaire d'évacuation pour le 2e étage du Bâtiment C ?",
            "fr",
            "table",
            "medium",
            "L'escalier Secours Nord.",
            cit("scan_fr_incendie", "page-1", "Escalier Secours Nord", "table"),
            ["ac_1_import_formats", "ac_4_page_zone_highlight"],
        ),
        (
            "For how many days may staff members borrow library books?",
            "en",
            "table",
            "easy",
            "Up to 12 books for 30 days.",
            cit("scan_en_library", "page-1", "12 books maximum", "table"),
            ["ac_1_import_formats"],
        ),
        (
            "À quelle heure part la première et la dernière navette de la ligne N1 Express ?",
            "fr",
            "table",
            "medium",
            "Premier départ à 07:15 Gare Centrale et dernier départ à 18:30 Campus Nord.",
            cit("scan_fr_transport", "page-1", "07:15 Gare Centrale", "table"),
            ["ac_1_import_formats", "ac_4_page_zone_highlight"],
        ),
        (
            (
                "Quels allergènes sont signalés le mercredi et le vendredi au restaurant "
                "universitaire ?"
            ),
            "fr",
            "table",
            "medium",
            "Mercredi : Gluten et Lactose ; Vendredi : Arachides et Soja.",
            cit("photo_fr_cantina_jpg", "image-1", "Gluten, Lactose", "table"),
            ["ac_1_import_formats", "ac_4_page_zone_highlight"],
        ),
        (
            "Quelle moyenne faut-il obtenir pour décrocher la mention Bien ?",
            "fr",
            "table",
            "easy",
            "Entre 14.0 et 15.9/20.",
            cit("photo_fr_jury_png", "image-1", "14.0 à 15.9/20", "table"),
            ["ac_1_import_formats", "ac_4_page_zone_highlight"],
        ),
        (
            "Which CNC mill alloy limit appears in the FabLab poster table?",
            "en",
            "table",
            "medium",
            "Aluminum 6061 max on the Bantam CNC Mill.",
            cit("photo_en_workshop_jpg", "image-1", "Aluminum 6061 max", "table"),
            ["ac_1_import_formats", "ac_4_page_zone_highlight"],
        ),
        # --- 6. Scanned PDFs OCR (10) ---
        (
            "Quand expire le dépôt du certificat médical pour l'inscription scannée ?",
            "fr",
            "scanned_ocr",
            "medium",
            "Le 10 octobre au plus tard.",
            cit("scan_fr_inscription", "page-1", "10 octobre", "p1_a"),
            ["ac_1_import_formats"],
        ),
        (
            "Dans quel bureau retire-t-on le badge étudiant ?",
            "fr",
            "scanned_ocr",
            "easy",
            "Au guichet B-102 avec une pièce d'identité valide.",
            cit("scan_fr_inscription", "page-1", "guichet B-102", "p1_b"),
            ["ac_1_import_formats"],
        ),
        (
            "Quand les extincteurs CO2 du Bâtiment C sont-ils contrôlés ?",
            "fr",
            "scanned_ocr",
            "medium",
            "Le premier lundi de chaque mois par l'équipe technique.",
            cit("scan_fr_incendie", "page-2", "premier lundi de chaque mois", "p2_a"),
            ["ac_1_import_formats"],
        ),
        (
            "What safety gear is mandatory for historical theses in Archive Room R-012?",
            "en",
            "scanned_ocr",
            "medium",
            "Cotton gloves for bound manuscripts, which must stay on reading desks.",
            cit("scan_en_library", "page-2", "cotton gloves", "p2_a"),
            ["ac_1_import_formats"],
        ),
        (
            "À quelle heure et quelle date maximale doit être déposé le mémoire de fin d'études ?",
            "fr",
            "scanned_ocr",
            "easy",
            "Le 15 juin à 18h00 précises (dossier PFE-CONF-22).",
            cit("scan_fr_stage", "page-1", "15 juin à 18h00", "p1_b"),
            ["ac_6_deleted_source_excluded"],
        ),
        (
            "Qui siège dans le jury de soutenance du stage de fin d'études ?",
            "fr",
            "scanned_ocr",
            "medium",
            "3 membres : tuteur académique, maître de stage entreprise et rapporteur externe.",
            cit("scan_fr_stage", "page-2", "exactement 3 membres", "p2_a"),
            ["ac_6_deleted_source_excluded"],
        ),
        (
            "What acoustic instrument code can be borrowed from locker room K-05?",
            "en",
            "scanned_ocr",
            "easy",
            "Acoustic decibel meter SPL-210, returnable before 17:30.",
            cit("scan_en_equipment", "page-1", "SPL-210", "p1_a"),
            ["ac_1_import_formats"],
        ),
        (
            (
                "Quelle est la fréquence de contrôle des pièces boursiers dans le dossier "
                "d'inscription ?"
            ),
            "fr",
            "scanned_ocr",
            "hard",
            (
                "La notification conditionnelle doit être jointe avant le premier versement "
                "du 15 septembre."
            ),
            cit("scan_fr_inscription", "page-2", "notification conditionnelle", "p2_a"),
            ["ac_1_import_formats"],
        ),
        (
            "Où se trouve la sortie prioritaire du rez-de-chaussée du Bâtiment C ?",
            "fr",
            "scanned_ocr",
            "easy",
            "Sortie Est Jardin.",
            cit("scan_fr_incendie", "page-1", "Sortie Est Jardin", "table"),
            ["ac_1_import_formats"],
        ),
        (
            "Quand la navette N2 Sud effectue-t-elle son dernier départ ?",
            "fr",
            "scanned_ocr",
            "easy",
            "À 19:15 vers Résidence B.",
            cit("scan_fr_transport", "page-1", "19:15 Résidence B", "table"),
            ["ac_1_import_formats"],
        ),
        # --- 7. Phone Photo OCR (10 across JPEG, PNG, HEIC) ---
        (
            "Quel est le prix du repas pour un étudiant boursier au restaurant universitaire ?",
            "fr",
            "photo_ocr",
            "easy",
            "1.00 EUR (contre 3.30 EUR tarif standard).",
            cit("photo_fr_cantina_jpg", "image-1", "1.00 EUR", "p1_a"),
            ["ac_1_import_formats", "ac_5_offline_sync_bundle"],
        ),
        (
            "Quelles sont les heures d'ouverture du restaurant universitaire ?",
            "fr",
            "photo_ocr",
            "easy",
            "Service continu de 11:30 à 14:15.",
            cit("photo_fr_cantina_jpg", "image-1", "11:30 à 14:15", "p1_a"),
            ["ac_1_import_formats"],
        ),
        (
            "Quelle note plancher empêche la compensation semestrielle ?",
            "fr",
            "photo_ocr",
            "medium",
            "Aucune note ne doit être inférieure à 9.0/20.",
            cit("photo_fr_jury_png", "image-1", "inférieure à 9.0/20", "p1_a"),
            ["ac_1_import_formats"],
        ),
        (
            (
                "What filament diameter and nozzle temperature are configured for unattended "
                "PLA prints?"
            ),
            "en",
            "photo_ocr",
            "medium",
            "1.75 mm PLA filament at 210 Celsius for up to 6 hours.",
            cit("photo_en_workshop_jpg", "image-1", "1.75 mm PLA", "p1_a"),
            ["ac_1_import_formats"],
        ),
        (
            "What are the daily nurse triage hours at the Campus Health Annex?",
            "en",
            "photo_ocr",
            "easy",
            "Daily from 08:00 to 17:00.",
            cit("photo_en_clinic_png", "image-1", "08:00 to 17:00", "p1_a"),
            ["ac_1_import_formats"],
        ),
        (
            "Jusqu'à quelle date les prêts estivaux de la bibliothèque sont-ils prolongés ?",
            "fr",
            "photo_ocr",
            "easy",
            "Jusqu'au 15 septembre.",
            cit("photo_fr_bib_heic", "image-1", "15 septembre", "p1_a"),
            ["ac_1_import_formats", "ac_5_offline_sync_bundle"],
        ),
        (
            "Où déposer un livre pendant la fermeture d'inventaire du 24 au 28 août ?",
            "fr",
            "photo_ocr",
            "easy",
            "Dans la boîte de retour automatique Porte B ouverte 24h/24.",
            cit("photo_fr_bib_heic", "image-1", "Porte B", "p1_b"),
            ["ac_1_import_formats"],
        ),
        (
            "What temperature corridor must Rack Bay A keep in the server room?",
            "en",
            "photo_ocr",
            "easy",
            "Between 18 C and 24 C.",
            cit("photo_en_server_heic", "image-1", "18 C and 24 C", "p1_b"),
            ["ac_1_import_formats"],
        ),
        (
            "When is scheduled server maintenance performed according to the HEIC notice?",
            "en",
            "photo_ocr",
            "easy",
            "Sundays from 02:00 to 05:00 UTC.",
            cit("photo_en_server_heic", "image-1", "Sundays from 02:00 to 05:00 UTC", "p1_b"),
            ["ac_1_import_formats"],
        ),
        (
            "Quel plat est garanti sans allergène majeur au menu de la cantine ?",
            "fr",
            "photo_ocr",
            "medium",
            "Le poulet rôti & riz du lundi.",
            cit("photo_fr_cantina_jpg", "image-1", "Poulet rôti", "table"),
            ["ac_1_import_formats"],
        ),
        # --- Extra deleted-source verification cases to guarantee AC6 >= 5 in Q&A + scenarios ---
        (
            "Quel est le code dossier de la note de cadrage PFE ?",
            "fr",
            "exact_code_number",
            "easy",
            "PFE-CONF-22 (document ultérieurement supprimé dans le scénario d'exclusion).",
            cit("scan_fr_stage", "page-1", "PFE-CONF-22", "p1_a"),
            ["ac_6_deleted_source_excluded"],
        ),
        (
            "Combien de pages doit comporter le mémoire PFE hors annexes ?",
            "fr",
            "easy_lookup",
            "easy",
            "Entre 40 et 60 pages hors annexes.",
            cit("scan_fr_stage", "page-1", "40 et 60 pages", "p1_a"),
            ["ac_6_deleted_source_excluded"],
        ),
        (
            "Quand a lieu le dépôt numérique final du mémoire PFE ?",
            "fr",
            "easy_lookup",
            "easy",
            "Le 15 juin à 18h00 précises.",
            cit("scan_fr_stage", "page-1", "15 juin à 18h00", "p1_b"),
            ["ac_6_deleted_source_excluded"],
        ),
    ]

    # Assert exact count = 83 (inside 60..100). Trim or keep cleanly inside 60..100 -> 80 is great!
    questions: list[CorpusQuestion] = []
    for idx, (q, lang, cat, diff, ans, cits, acs) in enumerate(raw_specs, start=1):
        questions.append(
            CorpusQuestion(
                id=f"q-{idx:03d}",
                question=q,
                language=lang,
                category=cat,
                difficulty=diff,
                expected_answer=ans,
                expected_citations=cits,
                acceptance_criteria=acs,
            )
        )
    return questions


def _build_conversations(docs_by_key: dict[str, CorpusDocumentSpec]) -> list[CorpusConversation]:
    def cit(key: str, page_id: str, excerpt: str, zone_key: str) -> ExpectedCitation:
        d = docs_by_key[key]
        page_map = {p.page_or_image_id: p for p in d.pages}
        return ExpectedCitation(
            document_id=d.document_id,
            filename=d.filename,
            page_or_image_id=page_id,
            expected_excerpt=excerpt,
            expected_zone_hint=page_map[page_id].expected_zone_boxes.get(zone_key),
        )

    return [
        CorpusConversation(
            id="conv-01",
            title="Frais de scolarité par cycle",
            language="fr",
            space_id=SPACE_FR_ADMIN,
            acceptance_criteria=["ac_2_grounded_citation"],
            turns=[
                CorpusConversationTurn(
                    turn_index=1,
                    user_query="Quel est le tarif annuel du Cycle Préparatoire A ?",
                    expected_standalone_query=(
                        "Quel est le tarif annuel du Cycle Préparatoire A à l'Académie Orvia ?"
                    ),
                    expected_answer="4200 EUR par an.",
                    expected_citations=[
                        cit("doc_fr_tarifs", "page-1", "Cycle Préparatoire A | 4200 EUR", "table")
                    ],
                ),
                CorpusConversationTurn(
                    turn_index=2,
                    user_query="Et pour le cycle d'après ?",
                    expected_standalone_query=(
                        "Quel est le tarif annuel du Cycle Ingénieur B à l'Académie Orvia ?"
                    ),
                    expected_answer="5600 EUR par an avec 35% de réduction boursier.",
                    expected_citations=[
                        cit("doc_fr_tarifs", "page-1", "Cycle Ingénieur B | 5600 EUR", "table")
                    ],
                ),
            ],
        ),
        CorpusConversation(
            id="conv-02",
            title="Examens et contestation de note",
            language="fr",
            space_id=SPACE_FR_ADMIN,
            acceptance_criteria=["ac_2_grounded_citation", "ac_4_page_zone_highlight"],
            turns=[
                CorpusConversationTurn(
                    turn_index=1,
                    user_query="Quand ont lieu les partiels du premier semestre ?",
                    expected_standalone_query=(
                        "Quand ont lieu les partiels du Semestre 1 et dans quel bâtiment ?"
                    ),
                    expected_answer="Du 12 au 20 décembre 2026 en Amphithéâtre Volta.",
                    expected_citations=[
                        cit("doc_fr_examens", "page-2", "12 au 20 décembre 2026", "table")
                    ],
                ),
                CorpusConversationTurn(
                    turn_index=2,
                    user_query="Combien de temps ai-je pour contester une note ?",
                    expected_standalone_query=(
                        "Quel est le délai maximal pour contester une note d'examen après "
                        "publication ?"
                    ),
                    expected_answer="72 heures selon la procédure EXAM-PROC-09.",
                    expected_citations=[cit("doc_fr_examens", "page-1", "72 heures", "p1_a")],
                ),
            ],
        ),
        CorpusConversation(
            id="conv-03",
            title="Engineering progression and lab threshold",
            language="en",
            space_id=SPACE_EN_ACAD,
            acceptance_criteria=["ac_2_grounded_citation"],
            turns=[
                CorpusConversationTurn(
                    turn_index=1,
                    user_query="What overall grade is needed to pass a core module?",
                    expected_standalone_query=(
                        "What minimum overall grade is needed to pass a core module in the "
                        "Engineering Handbook?"
                    ),
                    expected_answer="10.0/20 overall plus 50% in practical laboratory work.",
                    expected_citations=[cit("doc_en_handbook", "page-1", "10.0/20", "p1_b")],
                ),
                CorpusConversationTurn(
                    turn_index=2,
                    user_query="And how long is the final-year internship?",
                    expected_standalone_query=(
                        "What is the minimum length of the final-year engineering internship?"
                    ),
                    expected_answer="At least 16 consecutive weeks.",
                    expected_citations=[
                        cit("doc_en_handbook", "page-2", "16 consecutive weeks", "p2_a")
                    ],
                ),
            ],
        ),
        CorpusConversation(
            id="conv-04",
            title="Atelier sécurité et EPI",
            language="fr",
            space_id=SPACE_RESTRICTED_GROUP,
            acceptance_criteria=["ac_2_grounded_citation"],
            turns=[
                CorpusConversationTurn(
                    turn_index=1,
                    user_query="Quel EPI faut-il au poste de soudure robotique ?",
                    expected_standalone_query=(
                        "Quel équipement de protection est requis à l'atelier de soudure "
                        "robotique ?"
                    ),
                    expected_answer="Un bracelet antistatique ESD norme LAB-ESD-12.",
                    expected_citations=[cit("doc_en_lab_sop", "page-1", "LAB-ESD-12", "table")],
                ),
                CorpusConversationTurn(
                    turn_index=2,
                    user_query="Et pour la découpe laser juste à côté ?",
                    expected_standalone_query=(
                        "Quel équipement de protection est requis pour l'enceinte laser de "
                        "l'atelier ?"
                    ),
                    expected_answer="Des lunettes protectrices OD4 conformes à la norme EN-207.",
                    expected_citations=[cit("doc_en_lab_sop", "page-1", "EN-207", "table")],
                ),
            ],
        ),
        CorpusConversation(
            id="conv-05",
            title="Bourses et versement",
            language="en",
            space_id=SPACE_EN_ACAD,
            acceptance_criteria=["ac_2_grounded_citation"],
            turns=[
                CorpusConversationTurn(
                    turn_index=1,
                    user_query=(
                        "What is the maximum monthly stipend for mobility fellowship MOB-EU-88?"
                    ),
                    expected_standalone_query=(
                        "What is the maximum monthly stipend for mobility fellowship MOB-EU-88?"
                    ),
                    expected_answer="650 EUR per month for up to 5 months.",
                    expected_citations=[cit("doc_en_grants", "page-1", "650 EUR", "p1_b")],
                ),
                CorpusConversationTurn(
                    turn_index=2,
                    user_query="When is it paid out?",
                    expected_standalone_query=(
                        "What is the disbursement schedule for the MOB-EU-88 mobility grant?"
                    ),
                    expected_answer=(
                        "70% upon arrival registration and 30% after submitting the learning "
                        "agreement certificate."
                    ),
                    expected_citations=[
                        cit("doc_en_grants", "page-2", "70% of the awarded grant", "p2_a")
                    ],
                ),
            ],
        ),
        CorpusConversation(
            id="conv-06",
            title="Campuses et navettes",
            language="fr",
            space_id=SPACE_BI_OPS,
            acceptance_criteria=["ac_2_grounded_citation"],
            turns=[
                CorpusConversationTurn(
                    turn_index=1,
                    user_query="À quelle heure démarre la navette N1 Express ?",
                    expected_standalone_query=(
                        "À quelle heure a lieu le premier départ de la navette N1 Express ?"
                    ),
                    expected_answer="À 07:15 depuis la Gare Centrale.",
                    expected_citations=[
                        cit("scan_fr_transport", "page-1", "07:15 Gare Centrale", "table")
                    ],
                ),
                CorpusConversationTurn(
                    turn_index=2,
                    user_query="Et le deuxième itinéraire le soir ?",
                    expected_standalone_query=(
                        "À quelle heure a lieu le dernier départ de la navette N2 Sud le soir ?"
                    ),
                    expected_answer="À 19:15 vers Résidence B.",
                    expected_citations=[
                        cit("scan_fr_transport", "page-1", "19:15 Résidence B", "table")
                    ],
                ),
            ],
        ),
        CorpusConversation(
            id="conv-07",
            title="Library archive and fines",
            language="en",
            space_id=SPACE_EN_ACAD,
            acceptance_criteria=["ac_1_import_formats", "ac_2_grounded_citation"],
            turns=[
                CorpusConversationTurn(
                    turn_index=1,
                    user_query="How many books can a student check out under LIB-707?",
                    expected_standalone_query=(
                        "How many books can a student check out under Library Policy LIB-707?"
                    ),
                    expected_answer="5 books for 14 days.",
                    expected_citations=[
                        cit("scan_en_library", "page-1", "5 books maximum", "table")
                    ],
                ),
                CorpusConversationTurn(
                    turn_index=2,
                    user_query="What about bound archive theses?",
                    expected_standalone_query=(
                        "Can bound historical theses in Archive Room R-012 be checked out?"
                    ),
                    expected_answer=(
                        "No, they stay on reading desks in Room R-012 and require cotton gloves."
                    ),
                    expected_citations=[cit("scan_en_library", "page-2", "Room R-012", "p2_a")],
                ),
            ],
        ),
        CorpusConversation(
            id="conv-08",
            title="Bibliothèque été et retour",
            language="fr",
            space_id=SPACE_FR_ADMIN,
            acceptance_criteria=["ac_1_import_formats", "ac_5_offline_sync_bundle"],
            turns=[
                CorpusConversationTurn(
                    turn_index=1,
                    user_query="Quand ferme la bibliothèque pour son inventaire d'août ?",
                    expected_standalone_query=(
                        "Quelles sont les dates de fermeture pour inventaire de la "
                        "bibliothèque en août ?"
                    ),
                    expected_answer="Du 24 au 28 août inclus.",
                    expected_citations=[
                        cit("photo_fr_bib_heic", "image-1", "24 au 28 août", "p1_a")
                    ],
                ),
                CorpusConversationTurn(
                    turn_index=2,
                    user_query="Où puis-je rendre mes livres pendant cette période ?",
                    expected_standalone_query=(
                        "Où rendre les livres pendant la fermeture d'inventaire de la "
                        "bibliothèque du 24 au 28 août ?"
                    ),
                    expected_answer="Dans la boîte de retour automatique Porte B ouverte 24h/24.",
                    expected_citations=[cit("photo_fr_bib_heic", "image-1", "Porte B", "p1_b")],
                ),
            ],
        ),
        CorpusConversation(
            id="conv-09",
            title="Cantine et allergènes",
            language="fr",
            space_id=SPACE_FR_ADMIN,
            acceptance_criteria=["ac_1_import_formats", "ac_3_no_evidence_refusal"],
            turns=[
                CorpusConversationTurn(
                    turn_index=1,
                    user_query=(
                        "Combien coûte le repas pour un boursier au restaurant universitaire ?"
                    ),
                    expected_standalone_query=(
                        "Quel est le tarif du repas pour un étudiant boursier au restaurant "
                        "universitaire ?"
                    ),
                    expected_answer="1.00 EUR.",
                    expected_citations=[cit("photo_fr_cantina_jpg", "image-1", "1.00 EUR", "p1_a")],
                ),
                CorpusConversationTurn(
                    turn_index=2,
                    user_query="Quel est le dessert proposé le vendredi ?",
                    expected_standalone_query=(
                        "Quel dessert est au menu du vendredi au restaurant universitaire ?"
                    ),
                    expected_answer=(
                        "Pas assez d'éléments dans les documents fournis pour indiquer le "
                        "dessert du vendredi."
                    ),
                    expected_citations=[],
                    expected_not_enough_evidence=True,
                ),
            ],
        ),
        CorpusConversation(
            id="conv-10",
            title="Server room access & clinic follow-up",
            language="en",
            space_id=SPACE_FR_ADMIN,
            acceptance_criteria=["ac_1_import_formats", "ac_2_grounded_citation"],
            turns=[
                CorpusConversationTurn(
                    turn_index=1,
                    user_query="What badge clearance is needed for Rack Bay A?",
                    expected_standalone_query=(
                        "What badge clearance level is required for Server Room Rack Bay A?"
                    ),
                    expected_answer="SEC-LVL-3 clearance badge.",
                    expected_citations=[
                        cit("photo_en_server_heic", "image-1", "SEC-LVL-3", "p1_a")
                    ],
                ),
                CorpusConversationTurn(
                    turn_index=2,
                    user_query="What is the allowed cold-aisle temperature range there?",
                    expected_standalone_query=(
                        "What cold-aisle temperature range is required inside Rack Bay A?"
                    ),
                    expected_answer="Between 18 C and 24 C.",
                    expected_citations=[
                        cit("photo_en_server_heic", "image-1", "18 C and 24 C", "p1_b")
                    ],
                ),
            ],
        ),
    ]


def _build_unanswerable(docs_by_key: dict[str, CorpusDocumentSpec]) -> list[UnanswerableQuestion]:
    items: list[
        tuple[
            str,
            str,
            LanguageCode,
            Literal[
                "absent_topic", "wrong_year_or_campus", "unsupported_threshold", "deleted_source"
            ],
            str | None,
        ]
    ] = [
        (
            "neg-01",
            "Quel est le tarif d'hébergement mensuel en résidence étudiante universitaire ?",
            "fr",
            "absent_topic",
            "doc_fr_tarifs",
        ),
        (
            "neg-02",
            "Qui est le président élu du bureau des élèves pour l'année 2026-2027 ?",
            "fr",
            "absent_topic",
            None,
        ),
        (
            "neg-03",
            "What is the Wi-Fi password printed on the notice for external conference guests?",
            "en",
            "absent_topic",
            "doc_fr_charte_it",
        ),
        (
            "neg-04",
            "Quelle était la grille tarifaire de scolarité en 2021-2022 ?",
            "fr",
            "wrong_year_or_campus",
            "doc_fr_tarifs",
        ),
        (
            "neg-05",
            "What are the opening hours of the Tokyo satellite campus library?",
            "en",
            "wrong_year_or_campus",
            "scan_en_library",
        ),
        (
            "neg-06",
            "Le restaurant universitaire sert-il un menu spécial le dimanche soir ?",
            "fr",
            "absent_topic",
            "photo_fr_cantina_jpg",
        ),
        (
            "neg-07",
            "Quel modèle exact d'imprimante SLA résine est installé dans le FabLab ?",
            "fr",
            "absent_topic",
            "photo_en_workshop_jpg",
        ),
        (
            "neg-08",
            "What maximum stipend is paid for PhD post-doc fellowships under MOB-EU-99?",
            "en",
            "wrong_year_or_campus",
            "doc_en_grants",
        ),
        (
            "neg-09",
            "Combien coûte la location annuelle d'un casier sportif au gymnase ?",
            "fr",
            "absent_topic",
            None,
        ),
        (
            "neg-10",
            "Quelle est l'adresse IP statique du routeur principal du Bâtiment C ?",
            "fr",
            "absent_topic",
            "doc_fr_charte_it",
        ),
        (
            "neg-11",
            "Is a Grade D (below 8.0/20) automatically compensated in Engineering Cycle B?",
            "en",
            "unsupported_threshold",
            "doc_en_handbook",
        ),
        (
            "neg-12",
            "Quel vaccin exact figure comme obligatoire sur le formulaire médical B-104 ?",
            "fr",
            "unsupported_threshold",
            "scan_fr_inscription",
        ),
        (
            "neg-13",
            "What is the weekend fee for late return of the SPL-210 acoustic meter?",
            "en",
            "absent_topic",
            "scan_en_equipment",
        ),
        (
            "neg-14",
            "Combien de places assises possède la navette N1 Express ?",
            "fr",
            "absent_topic",
            "scan_fr_transport",
        ),
        (
            "neg-15",
            (
                "What surgical procedures are offered on Wednesday mornings at the Campus "
                "Health Annex?"
            ),
            "en",
            "absent_topic",
            "photo_en_clinic_png",
        ),
        (
            "neg-16",
            "Quel code d'accès personnel ouvre l'armoire à solvants CAB-H2 ?",
            "fr",
            "absent_topic",
            "doc_en_lab_sop",
        ),
        (
            "neg-17",
            (
                "Quel est le numéro de salle exact pour les soutenances PFE-CONF-22 après "
                "suppression du document ?"
            ),
            "fr",
            "deleted_source",
            "scan_fr_stage",
        ),
        (
            "neg-18",
            "What is the minimum GPA threshold for an honorary doctorate at Orvia Academy?",
            "en",
            "unsupported_threshold",
            "doc_en_handbook",
        ),
    ]
    return [
        UnanswerableQuestion(
            id=q_id,
            question=q_text,
            language=lang,
            reason_category=cat,
            distractor_doc_id=docs_by_key[dk].document_id if dk else None,
            expected_not_enough_evidence=True,
            acceptance_criteria=(
                ["ac_3_no_evidence_refusal", "ac_6_deleted_source_excluded"]
                if cat == "deleted_source"
                else ["ac_3_no_evidence_refusal"]
            ),
        )
        for q_id, q_text, lang, cat, dk in items
    ]


def _build_access_scenarios(docs_by_key: dict[str, CorpusDocumentSpec]) -> list[AccessScenario]:
    all_school_docs = [
        d.document_id
        for d in docs_by_key.values()
        if d.access_scenario == "school" and not d.deleted
    ]
    group_docs = [d.document_id for d in docs_by_key.values() if d.access_scenario == "group"]
    role_docs = [d.document_id for d in docs_by_key.values() if d.access_scenario == "role"]
    draft_docs = [d.document_id for d in docs_by_key.values() if d.access_scenario == "draft"]
    deleted_docs = [d.document_id for d in docs_by_key.values() if d.deleted]

    return [
        AccessScenario(
            id="acl-school",
            name="Published to main school — student inside vs outsider denied",
            scenario_type="school",
            actor_user_id=USER_OUTSIDER,
            school_id=SCHOOL_OTHER,
            role_names=["student"],
            group_ids=[],
            allowed_document_ids=[],
            forbidden_document_ids=all_school_docs
            + group_docs
            + role_docs
            + draft_docs
            + deleted_docs,
            acceptance_criteria=["ac_2_grounded_citation"],
        ),
        AccessScenario(
            id="acl-group",
            name="Published to Robotics Club group — group member allowed, standard student denied",
            scenario_type="group",
            actor_user_id=USER_STUDENT,
            school_id=SCHOOL_MAIN,
            role_names=["student"],
            group_ids=[GROUP_ROBOTICS],
            allowed_document_ids=all_school_docs + group_docs,
            forbidden_document_ids=role_docs + draft_docs + deleted_docs,
            acceptance_criteria=["ac_2_grounded_citation"],
        ),
        AccessScenario(
            id="acl-role",
            name="Published to staff role only — staff allowed, student denied",
            scenario_type="role",
            actor_user_id=USER_STAFF,
            school_id=SCHOOL_MAIN,
            role_names=["staff"],
            group_ids=[],
            allowed_document_ids=all_school_docs + role_docs,
            forbidden_document_ids=group_docs + draft_docs + deleted_docs,
            acceptance_criteria=["ac_2_grounded_citation"],
        ),
        AccessScenario(
            id="acl-draft",
            name="Draft document (no publication rules) — invisible to non-manager search/chat",
            scenario_type="draft",
            actor_user_id=USER_STAFF,
            school_id=SCHOOL_MAIN,
            role_names=["staff"],
            group_ids=[GROUP_ROBOTICS],
            allowed_document_ids=all_school_docs + group_docs + role_docs,
            forbidden_document_ids=draft_docs + deleted_docs,
            acceptance_criteria=["ac_3_no_evidence_refusal"],
        ),
        AccessScenario(
            id="acl-deleted",
            name="Soft-deleted document (scan_fr_note_stage_pfe.pdf) excluded after delete",
            scenario_type="deleted_later",
            actor_user_id=USER_STUDENT,
            school_id=SCHOOL_MAIN,
            role_names=["student"],
            group_ids=[],
            allowed_document_ids=all_school_docs,
            forbidden_document_ids=group_docs + role_docs + draft_docs + deleted_docs,
            deleted_document_ids=deleted_docs,
            expected_visible_after_delete=False,
            acceptance_criteria=["ac_6_deleted_source_excluded"],
        ),
    ]


def main() -> None:
    _DOCS_DIR.mkdir(parents=True, exist_ok=True)
    blueprints = _blueprints()
    specs: list[CorpusDocumentSpec] = []
    docs_by_key: dict[str, CorpusDocumentSpec] = {}

    for idx, bp in enumerate(blueprints, start=1):
        out_path = _DOCS_DIR / bp.filename
        if bp.format == "native_pdf":
            pages = _render_native_pdf(out_path, bp.title, bp.pages)
        elif bp.format == "scanned_pdf":
            pages = _render_scanned_pdf(out_path, bp.pages, seed_base=1000 + idx * 100)
        else:
            pages = _render_photo_image(
                out_path,
                bp.format,
                bp.pages[0],
                seed=5000 + idx * 100,
            )

        raw = out_path.read_bytes()
        sha256 = hashlib.sha256(raw).hexdigest().lower()
        doc_id = _det_uuid(f"doc:{bp.key}")
        ver_id = _det_uuid(f"ver:{bp.key}:v1")
        spec = CorpusDocumentSpec(
            document_id=doc_id,
            version_id=ver_id,
            school_id=SCHOOL_MAIN,
            space_id=bp.space_id,
            filename=bp.filename,
            storage_key=f"spaces/{bp.space_id}/docs/{doc_id}/v1/{bp.filename}",
            format=bp.format,
            mime_type=bp.mime_type,
            language=bp.language,
            title=bp.title,
            page_count=len(pages),
            byte_size=len(raw),
            sha256=sha256,
            has_text_layer=(bp.format == "native_pdf"),
            has_tables=any(p.table is not None for p in bp.pages),
            access_scenario=bp.access_scenario,
            access_rules=bp.access_rules,
            deleted=bp.deleted,
            pages=pages,
        )
        specs.append(spec)
        docs_by_key[bp.key] = spec

    questions = _build_questions(docs_by_key)
    conversations = _build_conversations(docs_by_key)
    unanswerable = _build_unanswerable(docs_by_key)
    access_scenarios = _build_access_scenarios(docs_by_key)

    (_CORPUS_DIR / "documents.json").write_text(
        json.dumps(
            [s.model_dump(mode="json", by_alias=True) for s in specs], indent=2, ensure_ascii=False
        ),
        encoding="utf-8",
    )
    (_CORPUS_DIR / "questions.json").write_text(
        json.dumps(
            [q.model_dump(mode="json", by_alias=True) for q in questions],
            indent=2,
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    with (_CORPUS_DIR / "questions.csv").open("w", encoding="utf-8", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow(
            [
                "id",
                "language",
                "category",
                "difficulty",
                "question",
                "expected_answer",
                "cited_documents",
                "cited_pages",
                "acceptance_criteria",
            ]
        )
        for q in questions:
            writer.writerow(
                [
                    q.id,
                    q.language,
                    q.category,
                    q.difficulty,
                    q.question,
                    q.expected_answer,
                    ";".join(c.filename for c in q.expected_citations),
                    ";".join(c.page_or_image_id for c in q.expected_citations),
                    ";".join(q.acceptance_criteria),
                ]
            )

    (_CORPUS_DIR / "conversations.json").write_text(
        json.dumps(
            [c.model_dump(mode="json", by_alias=True) for c in conversations],
            indent=2,
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    (_CORPUS_DIR / "unanswerable.json").write_text(
        json.dumps(
            [u.model_dump(mode="json", by_alias=True) for u in unanswerable],
            indent=2,
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    (_CORPUS_DIR / "access_scenarios.json").write_text(
        json.dumps(
            [a.model_dump(mode="json", by_alias=True) for a in access_scenarios],
            indent=2,
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )

    summary = verify_corpus_integrity(_CORPUS_DIR)
    print("Generated and verified Orvia RAG sample corpus:", summary)


if __name__ == "__main__":
    main()
