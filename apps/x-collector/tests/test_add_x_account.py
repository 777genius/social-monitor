from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest

_SPEC = importlib.util.spec_from_file_location(
    "add_x_account", Path(__file__).parents[1] / "bin" / "add_x_account.py"
)
tool = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(tool)

SESSION = {"username": "NewOne", "auth_token": "a" * 40, "ct0": "c" * 64}
LIMIT = {"dailyRequests": 10, "dailyTweets": 100, "priority": 50}


def test_merge_appends_to_both_files_without_mutating_inputs():
    cookies = [{"username": "old", "cookies": {"auth_token": "x", "ct0": "y"}}]
    limits = {"accounts": [{"username": "old", "priority": 0}]}

    new_cookies, new_limits, mode = tool.merge_account(cookies, limits, SESSION, LIMIT)

    assert mode == "add"
    assert [a["username"] for a in new_cookies] == ["old", "NewOne"]
    assert new_cookies[1]["cookies"] == {"auth_token": SESSION["auth_token"], "ct0": SESSION["ct0"]}
    assert new_limits["accounts"][1] == {"username": "NewOne", **LIMIT}
    assert len(cookies) == 1 and len(limits["accounts"]) == 1


def test_known_login_only_gets_new_cookies_and_keeps_limits_and_extras():
    cookies = [{"username": "newone", "note": "keep", "cookies": {"auth_token": "old", "ct0": "old", "kdt": "k"}}]
    limits = {"accounts": [{"username": "newone", "priority": 7}]}

    new_cookies, new_limits, mode = tool.merge_account(cookies, limits, SESSION, LIMIT)

    assert mode == "update"
    assert new_cookies[0]["note"] == "keep"
    assert new_cookies[0]["cookies"] == {"auth_token": SESSION["auth_token"], "ct0": SESSION["ct0"], "kdt": "k"}
    assert new_limits is limits and cookies[0]["cookies"]["auth_token"] == "old"


def test_limits_entry_without_cookies_is_refused():
    with pytest.raises(ValueError, match="not in cookies.json"):
        tool.merge_account([], {"accounts": [{"username": "NEWONE"}]}, SESSION, LIMIT)
