from __future__ import annotations

from x_collector.account_fingerprint import (
    FINGERPRINT_PROFILES,
    fingerprint_profile_for,
    install_per_account_fingerprint,
)

ACCOUNT = {"auth_token": "t" * 40, "csrf": "c" * 64}


def test_profile_is_stable_per_login_and_ignores_case_and_spaces():
    assert fingerprint_profile_for("Alice") == fingerprint_profile_for(" alice ")
    assert fingerprint_profile_for("alice") in FINGERPRINT_PROFILES


def test_different_logins_spread_over_several_profiles():
    profiles = {fingerprint_profile_for(f"account_{n}") for n in range(40)}
    assert len(profiles) >= 4


def test_builder_uses_the_account_profile_and_restores_the_default():
    from Scweet.account_session import AccountSessionBuilder

    install_per_account_fingerprint()
    install_per_account_fingerprint()  # idempotent
    seen: list[str] = []

    class Session:
        headers: dict = {}
        cookies = None

        def close(self) -> None:
            pass

    def factory() -> Session:
        seen.append(builder.impersonate)
        return Session()

    builder = AccountSessionBuilder(session_factory=factory, impersonate="chrome")
    for login in ("alice", "bob", None):
        try:
            builder.build({**ACCOUNT, "username": login} if login else dict(ACCOUNT))
        except Exception:
            pass  # only the profile seen at session creation matters here

    assert seen[0] == fingerprint_profile_for("alice")
    assert seen[1] == fingerprint_profile_for("bob")
    assert builder.impersonate == "chrome"
