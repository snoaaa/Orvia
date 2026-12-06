"""Core runtime configuration, middleware, security, and shared errors."""

from orvia_rag.core.backend_client import (
    BackendCallbackClient,
    BackendCallbackConfigError,
    BackendCallbackError,
)
from orvia_rag.core.config import RagSettings, clear_settings_cache, get_settings
from orvia_rag.core.exception_handlers import (
    CONTRACT_VERSION_HEADER,
    register_exception_handlers,
    validate_contract_version_header,
)
from orvia_rag.core.middleware import REQUEST_ID_HEADER, RequestIdMiddleware
from orvia_rag.core.security import (
    API_VERSION_HEADER,
    SERVICE_TOKEN_HEADER,
    ServiceAuthMiddleware,
    verify_service_token,
)

__all__ = [
    "API_VERSION_HEADER",
    "CONTRACT_VERSION_HEADER",
    "REQUEST_ID_HEADER",
    "SERVICE_TOKEN_HEADER",
    "BackendCallbackClient",
    "BackendCallbackConfigError",
    "BackendCallbackError",
    "RagSettings",
    "RequestIdMiddleware",
    "ServiceAuthMiddleware",
    "clear_settings_cache",
    "get_settings",
    "register_exception_handlers",
    "validate_contract_version_header",
    "verify_service_token",
]
