"""Exception types raised by the Wraith client."""

from __future__ import annotations

from typing import Optional


class WraithError(Exception):
    """Base class for all errors raised by the Wraith client."""


class WraithAPIError(WraithError):
    """Raised when the API returns a non-2xx response.

    Attributes:
        status_code: The HTTP status code returned by the API.
        message: The error message extracted from the response body, if any.
        code: The stable machine-readable error code from the body, if present.
        retry_after: Seconds to wait before retrying from the Retry-After
            header, if present.
    """

    def __init__(
        self,
        status_code: int,
        message: Optional[str] = None,
        code: Optional[str] = None,
        retry_after: Optional[int] = None,
    ):
        self.status_code = status_code
        self.message = message or f"HTTP {status_code}"
        self.code = code
        self.retry_after = retry_after
        if code:
            detail = f"Wraith API error {status_code} ({code}): {self.message}"
        else:
            detail = f"Wraith API error {status_code}: {self.message}"
        super().__init__(detail)
