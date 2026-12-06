"""Optional antivirus scanner integration (#213, #227)."""

from orvia_rag.stores.antivirus.probe import ClamAvProbe
from orvia_rag.stores.antivirus.scanner import (
    AntivirusScanVerdict,
    AntivirusUnavailableError,
    ClamAvScanner,
)

__all__ = [
    "AntivirusScanVerdict",
    "AntivirusUnavailableError",
    "ClamAvProbe",
    "ClamAvScanner",
]
