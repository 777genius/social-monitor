"""Bounded current-account verification using the existing SDK session transport.

This is deliberately not a profile lookup or a challenge/login implementation.
Unsupported cookie authentication is a refusal, including a successful HTTP
response that does not identify the authenticated account.
"""
from __future__ import annotations

import json
import re
from hashlib import sha256
from time import monotonic
from typing import Any, Callable, Mapping

from .domain import XCollectorAuthError


VERIFY_CREDENTIALS_URL = (
    "https://api.x.com/1.1/account/verify_credentials.json"
    "?include_entities=false&skip_status=true"
)
MAX_IDENTITY_BYTES = 65_536
# Ordinary web-app fallback from the reviewed Scweet 5.8.3 wheel. The SDK's
# DEFAULT_X_BEARER_TOKEN itself is environment-overridable, not a trust anchor.
WEB_BEARER_SHA256 = "11d3072e6af2d409dfc2453bc83fb1bd4bacc9db302556fa1eda60241c49e12e"
_HANDLE = re.compile(r"[A-Za-z0-9_]{1,15}\Z")
_IDENTITY = re.compile(r"[1-9][0-9]{0,19}\Z")


def refused() -> XCollectorAuthError:
    return XCollectorAuthError("X session identity could not be verified")


def _object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise refused()
        result[key] = value
    return result


def verified_identity(raw: bytes, expected_handle: str) -> str:
    """Only the fixed authenticated-current-account response can satisfy this."""
    if not _HANDLE.fullmatch(expected_handle) or len(raw) > MAX_IDENTITY_BYTES:
        raise refused()
    try:
        value = json.loads(raw.decode("utf-8"), object_pairs_hook=_object)
    except Exception:
        raise refused() from None
    if not isinstance(value, dict) or value.get("errors") not in (None, []):
        raise refused()
    identity, handle = value.get("id_str"), value.get("screen_name")
    if (not isinstance(identity, str) or not _IDENTITY.fullmatch(identity)
            or not isinstance(handle, str) or not _HANDLE.fullmatch(handle)
            or handle.casefold() != expected_handle.casefold()):
        raise refused()
    if "id" in value and (type(value["id"]) is not int or str(value["id"]) != identity):
        raise refused()
    for flag in ("suspended", "needs_phone_verification", "require_some_consent", "is_guest"):
        if flag in value and value[flag] is not False:
            raise refused()
    if any(key in value for key in (
        "guest_token", "error", "error_code", "code", "challenge", "challenge_required",
    )):
        raise refused()
    return identity


def verify_candidate_identity(
    candidate: Mapping[str, Any], *, before_request: Callable[[], None],
    before_send: Callable[[], None], proxy: Any = None,
) -> str:
    """One read through Scweet's own cookie/header builder, with no retries.

    The legacy endpoint is used by upstream Scweet 5.9 account_state. Unlike
    that method, this boundary requires the current account's id and handle.
    No app-only/OAuth credential is substituted for this candidate's session.
    """
    from Scweet.account_session import AccountSessionBuilder, DEFAULT_X_BEARER_TOKEN
    from curl_cffi import CurlOpt

    session = response = None
    try:
        # A user OAuth bearer could identify its own user while these cookies
        # belong to somebody else. Only the SDK's ordinary web application
        # bearer may accompany the candidate cookie session for this proof.
        bearer = candidate.get("bearer") or DEFAULT_X_BEARER_TOKEN
        if type(bearer) is not str or sha256(bearer.encode("utf-8")).hexdigest() != WEB_BEARER_SHA256:
            raise refused()
        deadline = monotonic() + 10
        builder = AccountSessionBuilder(
            api_http_mode="sync", timeout=10, proxy=proxy, default_bearer_token=bearer,
        )
        session, _ = builder.build(dict(candidate, bearer=bearer))
        curl_options = getattr(session, "curl_options", None)
        if type(curl_options) is not dict:
            raise refused()
        before_request()
        before_send()
        remaining_ms = int((deadline - monotonic()) * 1000)
        if remaining_ms <= 0:
            raise refused()
        # A streaming timeout alone is a low-speed limit. Set the native whole
        # transfer deadline after the durable debit, including connect and EOF.
        session.curl_options = {**curl_options, CurlOpt.TIMEOUT_MS: remaining_ms}
        response = session.get(
            VERIFY_CREDENTIALS_URL, timeout=10, allow_redirects=False, stream=True,
        )
        if (monotonic() > deadline or type(response.status_code) is not int or response.status_code != 200
                or str(response.url) != VERIFY_CREDENTIALS_URL):
            raise refused()
        content_type = str(response.headers.get("content-type", "")).partition(";")[0].strip().lower()
        if content_type != "application/json":
            raise refused()
        raw = bytearray()
        for chunk in response.iter_content(chunk_size=4096):
            if (monotonic() > deadline or not isinstance(chunk, bytes)
                    or len(raw) + len(chunk) > MAX_IDENTITY_BYTES):
                raise refused()
            raw.extend(chunk)
        if monotonic() > deadline:
            raise refused()
        return verified_identity(bytes(raw), str(candidate.get("username", "")))
    except Exception:
        raise refused() from None
    finally:
        for resource in (response, session):
            close = getattr(resource, "close", None)
            if callable(close):
                try:
                    close()
                except Exception:
                    pass
