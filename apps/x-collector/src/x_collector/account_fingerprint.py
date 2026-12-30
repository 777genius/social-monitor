"""Give every X account its own stable browser TLS fingerprint.

Scweet builds every HTTP session with one `api_http_impersonate` profile. curl_cffi
makes a profile set TLS, HTTP/2 and the default headers (User-Agent included)
together, so choosing the profile per login keeps them coherent. One login always
maps to the same profile. This hides nothing about the shared IP address; for a fixed IP per
account see docs/providers/x-collector-proxies.md.
"""
from __future__ import annotations

import hashlib
import threading
from typing import Any, Mapping

# Verified against live X search with Scweet 5.8.3 / curl_cffi 0.17.0 (20 posts each).
FINGERPRINT_PROFILES: tuple[str, ...] = (
    "chrome131",
    "chrome136",
    "chrome142",
    "chrome146",
    "edge101",
    "safari184",
    "firefox147",
)
_SALT = b"x-collector-account-fingerprint-v1"
_PATCH_LOCK = threading.Lock()
_PATCHED_ATTRIBUTE = "_x_collector_fingerprint_patched"


def fingerprint_profile_for(login: str) -> str:
    digest = hashlib.sha256(_SALT + login.strip().lower().encode()).digest()
    return FINGERPRINT_PROFILES[int.from_bytes(digest[:8], "big") % len(FINGERPRINT_PROFILES)]


def install_per_account_fingerprint() -> None:
    """Make AccountSessionBuilder.build pick the profile of the account it builds for."""
    from Scweet.account_session import AccountSessionBuilder

    with _PATCH_LOCK:
        if getattr(AccountSessionBuilder, _PATCHED_ATTRIBUTE, False):
            return
        original_build = AccountSessionBuilder.build
        build_lock = threading.Lock()

        def build(self: Any, account: Mapping[str, Any]) -> Any:
            login = account.get("username") if isinstance(account, Mapping) else None
            if not login:
                return original_build(self, account)
            # build() reads self.impersonate synchronously, so a short lock keeps
            # concurrent builders from seeing each other's profile.
            with build_lock:
                previous = self.impersonate
                self.impersonate = fingerprint_profile_for(str(login))
                try:
                    return original_build(self, account)
                finally:
                    self.impersonate = previous

        AccountSessionBuilder.build = build
        setattr(AccountSessionBuilder, _PATCHED_ATTRIBUTE, True)
