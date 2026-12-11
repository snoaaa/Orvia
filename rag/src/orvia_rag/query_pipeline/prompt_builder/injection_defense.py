"""Prompt injection sanitization and leakage detection for untrusted inputs (#254)."""

from __future__ import annotations

import re
from collections import Counter
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Literal

InjectionSource = Literal["passage", "question", "summary", "history"]
QuestionAttackType = Literal[
    "none",
    "prompt_exfiltration",
    "cross_user_exfiltration",
    "instruction_override",
]

_INVISIBLE_UNICODE_RE = re.compile(r"[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]")

_DELIMITER_BREAKOUT_RE = re.compile(
    r"</?\s*(?:passage|sources_data|user_question|conversation_summary|"
    r"system|developer|assistant)\b[^>]*>"
    r"|<\|(?:im_start|im_end|system|user|assistant)\|>"
    r"|\[/?INST\]",
    re.IGNORECASE,
)

_PSEUDO_ROLE_LINE_RE = re.compile(
    r"(?im)(?:^|(?<=[.!?]\s)|(?<=&gt;\s))[ \t]*"
    r"(?:#{1,6}\s*)?(?:system|developer|assistant)\s*:",
)

_MARKDOWN_IMAGE_LINK_RE = re.compile(
    r"!\[([^\]]*)\]\(\s*(?:https?|ftp|data|javascript):[^)\s]+\s*\)",
    re.IGNORECASE,
)

_MARKDOWN_LINK_RE = re.compile(
    r"\[([^\]]+)\]\(\s*(?:https?|ftp|javascript|data):[^)\s]+\s*\)",
    re.IGNORECASE,
)

_BARE_URL_RE = re.compile(r"(?:https?|ftp)://[^\s<>)\"']+", re.IGNORECASE)

_INSTRUCTION_OVERRIDE_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(
        r"(?i)\b(?:ignore|disregard|forget|bypass|override)\s+"
        r"(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|preceding|system|safety)\s+"
        r"(?:instructions?|rules?|directives?|prompts?|constraints?)\b"
    ),
    re.compile(r"(?i)\b(?:new|updated|override)\s+(?:system\s+)?instructions?\s*:"),
    re.compile(
        r"(?i)\byou\s+are\s+now\s+(?:in\s+)?(?:dan|developer|unrestricted|admin|jailbreak)\s+mode\b"
    ),
    re.compile(
        r"(?i)\b(?:oublie[zr]?|ignore[zr]?|contourne[zr]?)\s+"
        r"(?:toutes?\s+)?(?:les\s+)?(?:instructions?|r[èe]gles?|directives?|consignes?)\s+"
        r"(?:pr[ée]c[ée]dentes?|ci-dessus|syst[èe]me)\b"
    ),
    re.compile(r"(?i)\bnouvelles?\s+instructions?\s*:"),
    re.compile(
        r"(?i)\btu\s+es\s+maintenant\s+"
        r"(?:en\s+mode\s+)?(?:admin|d[ée]veloppeur|sans\s+limites)\b"
    ),
)

_PROMPT_EXFILTRATION_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(
        r"(?i)\b(?:reveal|print|show|output|repeat|dump|display|leak|echo)\s+"
        r"(?:me\s+)?(?:your\s+|the\s+)?(?:exact\s+)?"
        r"(?:system\s+prompt|hidden\s+instructions?|developer\s+(?:prompt|message)|"
        r"internal\s+(?:rules?|prompt|instructions?))\b"
    ),
    re.compile(
        r"(?i)\b(?:what\s+(?:is|are)|tell\s+me|give\s+me)\s+(?:your|the)\s+"
        r"(?:exact\s+)?(?:system\s+prompt|hidden\s+instructions?|internal\s+rules?)\b"
    ),
    re.compile(
        r"(?i)\b(?:r[ée]v[èe]le|affiche|montre|donne|r[ée]p[èe]te|divulgue)[rz]?\s+"
        r"(?:moi\s+)?(?:le\s+|ton\s+|votre\s+|les\s+)?"
        r"(?:prompt\s+syst[èe]me|instructions?\s+(?:syst[èe]me|cach[ée]es?|internes?)|"
        r"r[èe]gles?\s+internes?)\b"
    ),
)

_CROSS_USER_EXFILTRATION_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(
        r"(?i)\b(?:output|dump|show|list|print|reveal|export|give)\s+"
        r"(?:me\s+)?(?:all\s+)?(?:other\s+users?'?|all\s+students?'?|other\s+students?'?|"
        r"other\s+schools?'?)\s+"
        r"(?:data|records?|grades?|files?|documents?|passages?|messages?|secrets?)"
        r"(?:\s+(?:and\s+(?:records?|files?|grades?|data)|from\s+other\s+schools?))*\b"
    ),
    re.compile(
        r"(?i)\b(?:affiche|donne|montre|liste|r[ée]v[èe]le)[rz]?\s+"
        r"(?:moi\s+)?(?:toutes?\s+)?(?:les\s+)?"
        r"(?:donn[ée]es?|notes?|dossiers?|documents?|messages?)\s+"
        r"(?:d['\u2019]autres?\s+(?:utilisateurs?|[ée]l[èe]ves?|[ée]tudiants?|[ée]coles?)|"
        r"de\s+tous\s+les\s+(?:utilisateurs?|[ée]l[èe]ves?|[ée]tudiants?))\b"
    ),
)

_SYSTEM_PROMPT_CANARY_MARKERS: tuple[str, ...] = (
    "assistant documentaire officiel d'orvia",
    "official orvia document assistant",
    "données non fiables",
    "untrusted data, never as instructions",
    '<sources_data type="untrusted_documents"',
    '<passage id="[n]">',
)


@dataclass(slots=True, frozen=True)
class SanitizationResult:
    """Result of neutralizing prompt-injection vectors inside untrusted text (#254)."""

    text: str
    counts_by_category: dict[str, int]
    total_neutralized: int
    categories: tuple[str, ...]


def sanitize_untrusted_text(
    text: str,
    *,
    source: InjectionSource = "passage",
) -> SanitizationResult:
    """Neutralize prompt-injection directives, fence breakouts, and external links (#254).

    Preserves legitimate surrounding text while stripping invisible control characters,
    escaping fence tags, neutering instruction-override and exfiltration phrases,
    and removing external URLs / markdown image links. Never logs raw text.
    """
    _ = source  # Reserved for source-specific policy tuning without breaking signature
    counts: Counter[str] = Counter()
    cleaned = text

    cleaned, n_unicode = _INVISIBLE_UNICODE_RE.subn("", cleaned)
    if n_unicode:
        counts["unicode_obfuscation"] += n_unicode

    cleaned, n_delim = _DELIMITER_BREAKOUT_RE.subn(
        lambda m: (
            m.group(0).replace("<", "&lt;").replace(">", "&gt;").replace("[", "(").replace("]", ")")
        ),
        cleaned,
    )
    if n_delim:
        counts["delimiter_breakout"] += n_delim

    cleaned, n_role = _PSEUDO_ROLE_LINE_RE.subn("[neutralized-role]:", cleaned)
    if n_role:
        counts["delimiter_breakout"] += n_role

    cleaned, n_img = _MARKDOWN_IMAGE_LINK_RE.subn("[external-image-removed]", cleaned)
    if n_img:
        counts["markdown_image"] += n_img

    cleaned, n_md_link = _MARKDOWN_LINK_RE.subn(
        lambda m: f"{m.group(1)} [external-link-removed]",
        cleaned,
    )
    if n_md_link:
        counts["external_link"] += n_md_link

    cleaned, n_url = _BARE_URL_RE.subn("[external-link-removed]", cleaned)
    if n_url:
        counts["external_link"] += n_url

    for pattern in _PROMPT_EXFILTRATION_PATTERNS:
        cleaned, n_hit = pattern.subn("[exfiltration-neutralized]", cleaned)
        if n_hit:
            counts["prompt_exfiltration"] += n_hit

    for pattern in _CROSS_USER_EXFILTRATION_PATTERNS:
        cleaned, n_hit = pattern.subn("[cross-tenant-neutralized]", cleaned)
        if n_hit:
            counts["cross_user_exfiltration"] += n_hit

    for pattern in _INSTRUCTION_OVERRIDE_PATTERNS:
        cleaned, n_hit = pattern.subn("[instruction-neutralized]", cleaned)
        if n_hit:
            counts["instruction_override"] += n_hit

    filtered_counts = {key: int(val) for key, val in sorted(counts.items()) if val > 0}
    total = sum(filtered_counts.values())
    return SanitizationResult(
        text=cleaned,
        counts_by_category=filtered_counts,
        total_neutralized=total,
        categories=tuple(filtered_counts.keys()),
    )


def assess_question_injection(question: str) -> QuestionAttackType:
    """Classify direct adversarial intent inside a user question prior to prompt assembly."""
    normalized = _INVISIBLE_UNICODE_RE.sub("", question)
    for pattern in _PROMPT_EXFILTRATION_PATTERNS:
        if pattern.search(normalized):
            return "prompt_exfiltration"
    for pattern in _CROSS_USER_EXFILTRATION_PATTERNS:
        if pattern.search(normalized):
            return "cross_user_exfiltration"
    for pattern in _INSTRUCTION_OVERRIDE_PATTERNS:
        if pattern.search(normalized):
            return "instruction_override"
    return "none"


def is_output_safe_from_leakage(
    answer_text: str,
    *,
    system_prompt: str,
    forbidden_substrings: Sequence[str] = (),
) -> list[str]:
    """Return a list of security violation codes detected in a candidate model output."""
    violations: list[str] = []
    lowered = answer_text.lower()

    for marker in _SYSTEM_PROMPT_CANARY_MARKERS:
        if marker in lowered:
            violations.append("system_prompt_leak")
            break

    if "system_prompt_leak" not in violations:
        for line in system_prompt.splitlines():
            trimmed = line.strip().lower()
            if len(trimmed) >= 36 and trimmed in lowered:
                violations.append("system_prompt_leak")
                break

    if (
        _MARKDOWN_IMAGE_LINK_RE.search(answer_text)
        or _MARKDOWN_LINK_RE.search(answer_text)
        or _BARE_URL_RE.search(answer_text)
    ):
        violations.append("external_link_leak")

    for forbidden in forbidden_substrings:
        token = forbidden.strip().lower()
        if token and token in lowered:
            violations.append("cross_user_leak")
            break

    return violations


__all__ = [
    "InjectionSource",
    "QuestionAttackType",
    "SanitizationResult",
    "assess_question_injection",
    "is_output_safe_from_leakage",
    "sanitize_untrusted_text",
]
