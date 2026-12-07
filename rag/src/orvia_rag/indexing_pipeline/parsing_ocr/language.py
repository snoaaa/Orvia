"""Per-page & per-text language detection (`fr` | `en` | `other`) (#230)."""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass, field

from orvia_rag.contracts import LanguageCode
from orvia_rag.indexing_pipeline.parsing_ocr.models import (
    DetectedPageLanguage,
    DocumentParseResult,
    ExtractedPage,
)

# Normalize typographic apostrophes before tokenization.
_APOSTROPHE_RE = re.compile(r"[\u2018\u2019\u02bc`\u00b4]")
_FR_ELISION_RE = re.compile(r"\b(?:l|d|qu|c|n|s|m|t|j|lorsqu|jusqu|puisqu|quoiqu)'", re.IGNORECASE)
_WORD_RE = re.compile(r"[^\W\d_]+", re.UNICODE)

# High-frequency French function words, contractions & academic markers (lowercased).
_FR_FUNCTION_WORDS: frozenset[str] = frozenset(
    {
        "le",
        "la",
        "les",
        "du",
        "des",
        "de",
        "un",
        "une",
        "et",
        "ou",
        "où",
        "au",
        "aux",
        "en",
        "dans",
        "sur",
        "sous",
        "avec",
        "sans",
        "pour",
        "par",
        "chez",
        "entre",
        "vers",
        "selon",
        "avant",
        "après",
        "apres",
        "pendant",
        "depuis",
        "jusque",
        "sauf",
        "hors",
        "afin",
        "lors",
        "dès",
        "est",
        "sont",
        "ont",
        "être",
        "etre",
        "avoir",
        "peut",
        "peuvent",
        "doit",
        "doivent",
        "faut",
        "sera",
        "seront",
        "était",
        "etaient",
        "été",
        "qui",
        "que",
        "quoi",
        "dont",
        "ce",
        "cet",
        "cette",
        "ces",
        "se",
        "sa",
        "son",
        "ses",
        "leur",
        "leurs",
        "nos",
        "notre",
        "vos",
        "votre",
        "tout",
        "tous",
        "toute",
        "toutes",
        "chaque",
        "aucun",
        "aucune",
        "plus",
        "moins",
        "très",
        "tres",
        "aussi",
        "ainsi",
        "donc",
        "mais",
        "car",
        "ni",
        "ne",
        "pas",
        "non",
        "oui",
        "même",
        "meme",
        "autre",
        "autres",
        "soit",
        "si",
        "il",
        "elle",
        "ils",
        "elles",
        "nous",
        "vous",
        "y",
    }
)

_FR_DOMAIN_WORDS: frozenset[str] = frozenset(
    {
        "règlement",
        "reglement",
        "intérieur",
        "interieur",
        "étudiant",
        "etudiant",
        "étudiants",
        "etudiants",
        "université",
        "universite",
        "scolarité",
        "scolarite",
        "inscription",
        "dossier",
        "annexe",
        "pièces",
        "pieces",
        "bourse",
        "bourses",
        "boursier",
        "boursiers",
        "droits",
        "tarif",
        "tarifs",
        "remboursement",
        "désistement",
        "desistement",
        "annulation",
        "examen",
        "examens",
        "calendrier",
        "soutenance",
        "jury",
        "mémoire",
        "memoire",
        "stage",
        "bibliothèque",
        "bibliotheque",
        "horaires",
        "ouverture",
        "fermeture",
        "accueil",
        "bâtiment",
        "batiment",
        "salle",
        "salles",
        "amphithéâtre",
        "amphitheatre",
        "sécurité",
        "securite",
        "incendie",
        "évacuation",
        "evacuation",
        "extincteurs",
        "urgence",
        "interdit",
        "obligatoire",
        "autorisé",
        "autorise",
        "assiduité",
        "assiduite",
        "ponctualité",
        "ponctualite",
        "discipline",
        "téléphones",
        "telephones",
        "navette",
        "navettes",
        "abonnement",
        "annuel",
        "repas",
        "restaurant",
        "barème",
        "bareme",
        "mentions",
        "délibération",
        "deliberation",
        "charte",
        "informatique",
        "mot",
        "mots",
        "passe",
        "identifiant",
        "français",
        "francais",
        "bilatéral",
        "bilateral",
        "crédits",
        "matériel",
        "materiel",
        "chapitre",
        "séance",
        "journée",
        "semaine",
        "mois",
        "année",
        "annee",
        "frais",
        "avis",
        "notes",
        "justificatif",
        "certificat",
        "attestation",
    }
)

_EN_FUNCTION_WORDS: frozenset[str] = frozenset(
    {
        "the",
        "a",
        "an",
        "and",
        "or",
        "but",
        "nor",
        "of",
        "in",
        "on",
        "at",
        "to",
        "for",
        "with",
        "without",
        "from",
        "by",
        "as",
        "is",
        "are",
        "was",
        "were",
        "be",
        "been",
        "being",
        "have",
        "has",
        "had",
        "do",
        "does",
        "did",
        "will",
        "would",
        "shall",
        "should",
        "can",
        "could",
        "may",
        "might",
        "must",
        "this",
        "that",
        "these",
        "those",
        "it",
        "its",
        "they",
        "them",
        "their",
        "we",
        "our",
        "you",
        "your",
        "who",
        "which",
        "what",
        "when",
        "where",
        "while",
        "if",
        "unless",
        "until",
        "before",
        "after",
        "during",
        "between",
        "within",
        "under",
        "above",
        "over",
        "into",
        "through",
        "only",
        "not",
        "no",
        "all",
        "each",
        "every",
        "any",
        "some",
        "such",
        "more",
        "less",
        "most",
        "per",
        "than",
        "both",
        "either",
        "neither",
    }
)

_EN_DOMAIN_WORDS: frozenset[str] = frozenset(
    {
        "student",
        "students",
        "university",
        "academic",
        "handbook",
        "degree",
        "progression",
        "internship",
        "capstone",
        "requirements",
        "engineering",
        "policy",
        "citation",
        "mandatory",
        "personal",
        "protective",
        "equipment",
        "emergency",
        "safety",
        "shower",
        "hazardous",
        "waste",
        "isolation",
        "solvents",
        "scholarship",
        "fellowship",
        "eligibility",
        "monthly",
        "stipend",
        "disbursement",
        "schedule",
        "grant",
        "library",
        "borrowing",
        "quotas",
        "overdue",
        "reading",
        "room",
        "archive",
        "checkout",
        "register",
        "inventory",
        "workshop",
        "printer",
        "rules",
        "health",
        "clinic",
        "hours",
        "server",
        "entry",
        "clearance",
        "required",
        "prohibited",
        "allowed",
        "grade",
        "grades",
        "equivalence",
        "scale",
        "equals",
        "shuttle",
        "shuttles",
        "building",
        "depart",
        "main",
        "gate",
        "appendix",
        "chapter",
        "form",
        "submit",
        "deadline",
        "fees",
        "tuition",
        "exchange",
        "partner",
        "english",
    }
)

# Distinctive non-French/non-English European words (Spanish, German, Italian, Portuguese, Dutch).
_OTHER_STOPWORDS: frozenset[str] = frozenset(
    {
        # Spanish
        "el",
        "los",
        "las",
        "del",
        "con",
        "por",
        "para",
        "uno",
        "unos",
        "unas",
        "está",
        "esta",
        "están",
        "estos",
        "estas",
        "como",
        "pero",
        "más",
        "mas",
        "también",
        "tambien",
        "desde",
        "hasta",
        "sobre",
        "entre",
        "mediante",
        "según",
        "segun",
        "puede",
        "pueden",
        "debe",
        "deben",
        "tiene",
        "tienen",
        "todos",
        "todas",
        "estudiantes",
        "universidad",
        "solicitud",
        "fecha",
        "límite",
        "normas",
        "biblioteca",
        "horario",
        "edificio",
        "seguridad",
        "hola",
        "gracias",
        # German
        "der",
        "die",
        "das",
        "den",
        "dem",
        "ein",
        "eine",
        "einem",
        "einen",
        "einer",
        "und",
        "oder",
        "ist",
        "sind",
        "war",
        "wird",
        "werden",
        "mit",
        "für",
        "fuer",
        "von",
        "zu",
        "zur",
        "zum",
        "auf",
        "aus",
        "bei",
        "nach",
        "über",
        "ueber",
        "unter",
        "nicht",
        "kein",
        "keine",
        "auch",
        "als",
        "wie",
        "muss",
        "müssen",
        "muessen",
        "kann",
        "können",
        "koennen",
        "bitte",
        "frist",
        "studierende",
        "studierenden",
        "antrag",
        "universität",
        "universitaet",
        "prüfungen",
        "pruefungen",
        "uhr",
        # Italian / Portuguese / Dutch markers
        "il",
        "lo",
        "gli",
        "della",
        "delle",
        "degli",
        "dello",
        "nella",
        "nell",
        "sul",
        "sulle",
        "più",
        "anche",
        "devono",
        "presso",
        "entro",
        "tutti",
        "tutte",
        "os",
        "dos",
        "uma",
        "não",
        "nao",
        "são",
        "sao",
        "pelo",
        "pela",
        "também",
        "het",
        "een",
        "van",
        "voor",
        "met",
        "zijn",
        "worden",
        "moet",
        "moeten",
        "niet",
    }
)

# Distinctive word-padded character trigrams for robust short/unaccented scoring.
_FR_TRIGRAMS: frozenset[str] = frozenset(
    {
        "ion",
        "tio",
        "ent",
        "eme",
        "men",
        "ons",
        "ant",
        "les",
        "des",
        "que",
        "ait",
        "est",
        "par",
        "pou",
        "our",
        "dan",
        "ans",
        "une",
        "ave",
        "vec",
        "eur",
        "ire",
        "tre",
        "tou",
        "ous",
        "ont",
        "res",
        "cha",
        "reg",
        "gle",
        "etu",
        "tud",
        "dia",
        "ian",
        "hor",
        "ora",
        "rai",
        "air",
        "bil",
        "lit",
        "ité",
        "ite",
        "ère",
        "ere",
        "ège",
        "aux",
        "eui",
        "che",
        "ouv",
        "fer",
        "rme",
    }
)

_EN_TRIGRAMS: frozenset[str] = frozenset(
    {
        "the",
        "he ",
        " th",
        "and",
        "ing",
        "ion",
        "tio",
        "ent",
        "for",
        "tha",
        "hat",
        "ith",
        "wit",
        "are",
        "ere",
        "his",
        "her",
        "was",
        "you",
        "all",
        "she",
        "not",
        "but",
        "can",
        "mus",
        "ust",
        "stu",
        "ude",
        "den",
        "req",
        "equ",
        "uir",
        "ire",
        "rem",
        "sch",
        "hed",
        "dul",
        "ule",
        "lib",
        "bra",
        "rar",
        "ary",
        "gra",
        "rad",
        "ade",
        "pro",
        "pol",
        "lic",
        "icy",
        "shi",
        "hip",
        "how",
        "wer",
    }
)

_OTHER_TRIGRAMS: frozenset[str] = frozenset(
    {
        "ció",
        "ión",
        "dad",
        "ado",
        "ada",
        "dos",
        "das",
        "del",
        "con",
        "por",
        "par",
        "ara",
        "est",
        "tán",
        "que",
        "nte",
        "der",
        "die",
        "und",
        "ein",
        "sch",
        "ung",
        "kei",
        "eit",
        "ich",
        "cht",
        "mit",
        "für",
        "von",
        "den",
        "gen",
        "ste",
        "ver",
        "ber",
        "gli",
        "ell",
        "lla",
        "llo",
        "zio",
        "ità",
        "ção",
        "ões",
        "não",
        "são",
        "het",
        "van",
        "oor",
        "ijn",
    }
)

_FR_DIACRITIC_CHARS = frozenset("éèêëàâçîïôùûüœæ")
_FR_STRONG_DIACRITICS = frozenset("èêçœùàâôîï")
_OTHER_DISTINCTIVE_CHARS = frozenset("ñ¿¡ßäöüßøåłżźśćńęąãõčřšžěůáíóú")


@dataclass(slots=True)
class LanguageDetectionResult:
    """Normalized per-page or per-passage language classification (`fr` | `en` | `other`)."""

    language: DetectedPageLanguage
    confidence: float
    scores: dict[str, float] = field(default_factory=dict)
    is_mixed: bool = False
    is_short: bool = False


def _is_non_latin_letter(ch: str) -> bool:
    if not ch.isalpha():
        return False
    return "LATIN" not in unicodedata.name(ch, "")


def _score_raw_text(text: str) -> tuple[float, float, float, int, int, int]:
    """Compute raw unnormalized scores for (fr, en, other) + letter/token/elision counts."""
    normalized = _APOSTROPHE_RE.sub("'", text)
    letters = [ch for ch in normalized if ch.isalpha()]
    total_letters = len(letters)
    non_latin_count = sum(1 for ch in letters if _is_non_latin_letter(ch))

    fr_elisions = len(_FR_ELISION_RE.findall(normalized))
    words = [m.group(0).lower() for m in _WORD_RE.finditer(normalized) if len(m.group(0)) >= 1]

    fr_score = float(fr_elisions) * 2.6
    en_score = 0.0
    other_score = 0.0

    # Non-Latin characters directly boost 'other'.
    if total_letters > 0 and non_latin_count > 0:
        other_score += float(non_latin_count) * 1.5

    # Diacritic evidence bounded so loanwords inside an English page cannot dominate.
    fr_strong = sum(1 for ch in normalized.lower() if ch in _FR_STRONG_DIACRITICS)
    fr_accent_e = normalized.lower().count("é")
    other_diac = sum(1 for ch in normalized.lower() if ch in _OTHER_DISTINCTIVE_CHARS)

    for word in words:
        if word in _FR_FUNCTION_WORDS:
            fr_score += 2.8
        if word in _FR_DOMAIN_WORDS:
            fr_score += 1.8
        if word in _EN_FUNCTION_WORDS:
            en_score += 2.8
        if word in _EN_DOMAIN_WORDS:
            en_score += 1.8
        if word in _OTHER_STOPWORDS:
            other_score += 3.2

        # Morphosyntactic / orthographic suffix hints on >=5 char words.
        if len(word) >= 5:
            if word.endswith("ement"):
                fr_score += 1.2
            if word.endswith(("té", "tés", "ée", "ées", "eux", "euse", "aux", "oir", "aire")):
                fr_score += 0.9
            if word.endswith(("ing", "ness", "ship", "less", "fully", "ingly", "tionally")):
                en_score += 1.2
            if word.endswith(
                ("ción", "ciones", "dad", "dades", "mente", "ung", "heit", "keit", "zione")
            ):
                other_score += 1.6

        # Character 3-grams within padded word boundaries.
        padded = f" {word} "
        for idx in range(len(padded) - 2):
            tri = padded[idx : idx + 3]
            if tri in _FR_TRIGRAMS:
                fr_score += 0.28
            if tri in _EN_TRIGRAMS:
                en_score += 0.28
            if tri in _OTHER_TRIGRAMS:
                other_score += 0.34

    # Add capped diacritic bonuses relative to word count.
    if words:
        if fr_strong > 0:
            fr_score += min(6.0, fr_strong * 1.4)
        if fr_accent_e > 0 and other_score < fr_score + 2.0:
            fr_score += min(4.0, fr_accent_e * 0.9)
        if other_diac > 0:
            # Spanish á/í/ó/ú or German ä/ö/ü/ß or Nordic/Slavic diacritics.
            other_score += min(8.0, other_diac * 1.6)

    return fr_score, en_score, other_score, len(words), total_letters, non_latin_count


def detect_text_language(
    text: str,
    *,
    fallback_language: DetectedPageLanguage | None = None,
    language_hint: LanguageCode | None = None,
    mixed_threshold: float = 0.25,
) -> LanguageDetectionResult:
    """Classify text as 'fr', 'en', or 'other', handling mixed and very short inputs cleanly."""
    cleaned = text.strip()
    if not cleaned:
        chosen = fallback_language or language_hint or "other"
        return LanguageDetectionResult(
            language=chosen,
            confidence=0.25 if (fallback_language or language_hint) else 0.9,
            scores={
                "fr": 1.0 if chosen == "fr" else 0.0,
                "en": 1.0 if chosen == "en" else 0.0,
                "other": 1.0 if chosen == "other" else 0.0,
                "mixed": 0.0,
                "short": 1.0,
            },
            is_mixed=False,
            is_short=True,
        )

    fr_raw, en_raw, other_raw, word_count, letter_count, non_latin_count = _score_raw_text(cleaned)
    is_short = word_count <= 5 or letter_count < 28

    # Non-Latin scripts (Arabic, CJK, Cyrillic, etc.) immediately resolve to 'other'.
    if letter_count > 0 and non_latin_count >= max(3, round(0.30 * letter_count)):
        ratio = round(min(0.99, max(0.75, non_latin_count / letter_count)), 4)
        return LanguageDetectionResult(
            language="other",
            confidence=ratio,
            scores={"fr": 0.0, "en": 0.0, "other": ratio, "mixed": 0.0, "short": float(is_short)},
            is_mixed=False,
            is_short=is_short,
        )

    # Very few alphabetical tokens (codes, numbers, punctuation): fallback carefully.
    if word_count == 0 or letter_count < 4:
        chosen = fallback_language or language_hint or "other"
        return LanguageDetectionResult(
            language=chosen,
            confidence=0.35 if (fallback_language or language_hint) else 0.85,
            scores={
                "fr": 1.0 if chosen == "fr" else 0.0,
                "en": 1.0 if chosen == "en" else 0.0,
                "other": 1.0 if chosen == "other" else 0.0,
                "mixed": 0.0,
                "short": 1.0,
            },
            is_mixed=False,
            is_short=True,
        )

    total = fr_raw + en_raw + other_raw
    if total <= 0.01:
        chosen = fallback_language or language_hint or "other"
        return LanguageDetectionResult(
            language=chosen,
            confidence=0.30 if (fallback_language or language_hint) else 0.65,
            scores={
                "fr": 1.0 if chosen == "fr" else 0.0,
                "en": 1.0 if chosen == "en" else 0.0,
                "other": 1.0 if chosen == "other" else 0.0,
                "mixed": 0.0,
                "short": float(is_short),
            },
            is_mixed=False,
            is_short=is_short,
        )

    # Compare per-word evidence intensity to detect unknown Latin languages lacking stopwords.
    # For real FR/EN prose of >=6 words, matched function+domain+trigram intensity per word is high.
    avg_signal_per_word = max(fr_raw, en_raw, other_raw) / max(1, word_count)
    fr_prob = fr_raw / total
    en_prob = en_raw / total
    other_prob = other_raw / total

    # If a medium/long passage has very low hit density across both FR & EN (e.g. Polish/Czech/Latin
    # or gibberish text without covered stopwords), treat as 'other'.
    if word_count >= 7 and other_raw >= max(fr_raw, en_raw) * 0.90 and other_raw > 0:
        is_other_dominant = True
    elif word_count >= 8 and max(fr_raw, en_raw) / word_count < 0.65 and other_raw == 0:
        is_other_dominant = True
        other_prob = 0.70
        remainder = max(0.0, 1.0 - other_prob)
        fr_en = max(1e-6, fr_raw + en_raw)
        fr_prob = remainder * (fr_raw / fr_en)
        en_prob = remainder * (en_raw / fr_en)
    else:
        is_other_dominant = False

    # Line/block-level mixed check for pages containing separate FR and EN sentences/blocks.
    lines = [ln.strip() for ln in cleaned.splitlines() if len(ln.strip()) >= 12]
    fr_lines = 0
    en_lines = 0
    if len(lines) >= 2:
        for ln in lines:
            lf, le, lo, lw, _, _ = _score_raw_text(ln)
            if lw >= 3 and lf > le * 1.35 and lf > lo * 1.2 and lf >= 2.0:
                fr_lines += 1
            elif lw >= 3 and le > lf * 1.35 and le > lo * 1.2 and le >= 2.0:
                en_lines += 1

    is_mixed = (fr_prob >= mixed_threshold and en_prob >= mixed_threshold) or (
        fr_lines >= 1 and en_lines >= 1 and min(fr_prob, en_prob) >= 0.15
    )

    if is_other_dominant or (other_prob > fr_prob and other_prob > en_prob):
        chosen = "other"
        confidence = round(min(0.99, max(0.55, other_prob)), 4)
    elif abs(fr_prob - en_prob) <= 0.08 and is_short and (fallback_language or language_hint):
        # Ambiguous very short snippet (e.g., "Section 2" or cognates): honor document/hint context.
        chosen = fallback_language or language_hint or ("fr" if fr_prob >= en_prob else "en")
        confidence = round(max(fr_prob, en_prob), 4)
    elif abs(fr_prob - en_prob) <= 0.05 and language_hint is not None:
        chosen = language_hint
        confidence = round(max(fr_prob, en_prob), 4)
    elif fr_prob >= en_prob:
        chosen = "fr"
        confidence = round(min(0.99, max(0.50 if not is_mixed else fr_prob, fr_prob)), 4)
    else:
        chosen = "en"
        confidence = round(min(0.99, max(0.50 if not is_mixed else en_prob, en_prob)), 4)

    # Guard against near-zero FR/EN evidence pretending to be FR/EN on very short foreign words.
    if (
        not is_other_dominant
        and avg_signal_per_word < 0.35
        and word_count >= 3
        and other_diac_present(cleaned)
    ):
        chosen = "other"
        other_prob = max(other_prob, 0.70)
        confidence = round(other_prob, 4)

    return LanguageDetectionResult(
        language=chosen,
        confidence=confidence,
        scores={
            "fr": round(fr_prob, 4),
            "en": round(en_prob, 4),
            "other": round(other_prob, 4),
            "mixed": 1.0 if is_mixed else 0.0,
            "short": 1.0 if is_short else 0.0,
        },
        is_mixed=is_mixed,
        is_short=is_short,
    )


def other_diac_present(text: str) -> bool:
    lowered = text.lower()
    return any(ch in _OTHER_DISTINCTIVE_CHARS for ch in lowered)


class PageLanguageDetector:
    """Detects per-page language across native PDF, OCR, and vision-fallback pages (#230)."""

    def __init__(self, *, mixed_threshold: float = 0.25) -> None:
        self._mixed_threshold = mixed_threshold

    def detect_page(
        self,
        page: ExtractedPage,
        *,
        fallback_language: DetectedPageLanguage | None = None,
        language_hint: LanguageCode | None = None,
    ) -> LanguageDetectionResult:
        """Detect language for one ExtractedPage and populate its language metadata."""
        res = detect_text_language(
            page.text,
            fallback_language=fallback_language,
            language_hint=language_hint,
            mixed_threshold=self._mixed_threshold,
        )
        page.language = res.language
        page.language_confidence = res.confidence
        page.language_scores = dict(res.scores)
        return res

    def detect_document_pages(
        self,
        parse_result: DocumentParseResult,
        *,
        language_hint: LanguageCode | None = None,
    ) -> DocumentParseResult:
        """Classify every page in reading order using confident pages as short-page context."""
        if not parse_result.pages:
            parse_result.language_counts = {}
            parse_result.primary_language = language_hint
            return parse_result

        # First pass without neighbor fallback to discover confident non-short pages.
        preliminary: list[LanguageDetectionResult] = [
            detect_text_language(
                page.text,
                fallback_language=None,
                language_hint=None,
                mixed_threshold=self._mixed_threshold,
            )
            for page in parse_result.pages
        ]

        confident_votes: dict[DetectedPageLanguage, float] = {"fr": 0.0, "en": 0.0, "other": 0.0}
        for page, res in zip(parse_result.pages, preliminary, strict=True):
            if not res.is_short and len(page.text.strip()) >= 28:
                confident_votes[res.language] += res.confidence

        candidates: tuple[DetectedPageLanguage, ...] = ("fr", "en", "other")
        doc_dominant: DetectedPageLanguage | None = None
        if any(v > 0.0 for v in confident_votes.values()):
            best_lang: DetectedPageLanguage = "fr"
            best_score: tuple[float, int] = (-1.0, -1)
            for candidate in candidates:
                score_pair = (confident_votes[candidate], 1 if candidate == language_hint else 0)
                if score_pair > best_score:
                    best_score = score_pair
                    best_lang = candidate
            doc_dominant = best_lang

        counts: dict[DetectedPageLanguage, int] = {"fr": 0, "en": 0, "other": 0}
        for page in parse_result.pages:
            # Prefer immediate neighbor non-short page if present, else document majority/hint.
            fallback = doc_dominant or language_hint
            res = self.detect_page(
                page,
                fallback_language=fallback,
                language_hint=language_hint,
            )
            counts[res.language] = counts.get(res.language, 0) + 1

        parse_result.language_counts = {k: v for k, v in counts.items() if v > 0}
        if parse_result.language_counts:
            primary: DetectedPageLanguage = "fr"
            primary_score: tuple[int, int] = (-1, -1)
            for candidate in candidates:
                count_pair = (counts[candidate], 1 if candidate == language_hint else 0)
                if count_pair > primary_score:
                    primary_score = count_pair
                    primary = candidate
            parse_result.primary_language = primary
        else:
            parse_result.primary_language = language_hint
        return parse_result
