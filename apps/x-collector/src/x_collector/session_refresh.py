"""Explicit one-shot owner maintenance; never invoked by collector startup."""
from __future__ import annotations

import argparse
import json
import sys

from .account_limit_profiles import load_account_limit_profiles
from .adaptive_account_limits import (
    AdaptiveAccountLimitPolicy, adapt_account_pool_limits,
    read_sqlite_account_limit_observations,
)
from .config import XCollectorSettings
from .ports import Clock
from .scweet_adapter import SystemClock, build_account_pool_limits
from .verified_session_provisioning import refresh_configured_session


class SafeParser(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        # argparse normally echoes invalid input, which may contain a secret.
        raise ValueError("Invalid session-refresh arguments")


def main(
    argv: list[str] | None = None, *, settings: XCollectorSettings | None = None,
    clock: Clock | None = None,
) -> int:
    parser = SafeParser(description="Verify and replace one configured X account session.",
                        allow_abbrev=False)
    parser.add_argument("--username", required=True, help="Existing account handle, without @")
    try:
        arguments = parser.parse_args(argv)
        settings = settings or XCollectorSettings.from_env()
        clock = clock or SystemClock()
        profiles = load_account_limit_profiles(
            inline_json=settings.scweet_account_limits_json,
            file_path=settings.scweet_account_limits_file,
        )
        configured = build_account_pool_limits(settings=settings, account_limit_profiles=profiles)
        limits = adapt_account_pool_limits(
            configured, read_sqlite_account_limit_observations(settings.scweet_db_path, clock.now()),
            AdaptiveAccountLimitPolicy(enabled=settings.scweet_adaptive_budget_enabled),
        )
        changed = refresh_configured_session(settings, limits, clock, arguments.username)
    except Exception:
        print(json.dumps({"result": "refused"}))
        return 2
    print(json.dumps({"result": "updated" if changed else "unchanged"}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
