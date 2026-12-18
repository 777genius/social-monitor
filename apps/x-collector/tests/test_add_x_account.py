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

    new_cookies, new_limits = tool.merge_account(cookies, limits, SESSION, LIMIT)

    assert [a["username"] for a in new_cookies] == ["old", "NewOne"]
    assert new_cookies[1]["cookies"] == {"auth_token": SESSION["auth_token"], "ct0": SESSION["ct0"]}
    assert new_limits["accounts"][1] == {"username": "NewOne", **LIMIT}
    assert len(cookies) == 1 and len(limits["accounts"]) == 1


@pytest.mark.parametrize("where", ["cookies", "limits"])
def test_merge_refuses_an_existing_login_case_insensitively(where):
    cookies = [{"username": "newone"}] if where == "cookies" else []
    limits = {"accounts": [{"username": "NEWONE"}] if where == "limits" else []}

    with pytest.raises(ValueError, match="already in"):
        tool.merge_account(cookies, limits, SESSION, LIMIT)
