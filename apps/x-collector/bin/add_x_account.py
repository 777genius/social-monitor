#!/usr/bin/env python3
"""Add one X account to the production x-collector pool from the operator machine.

The session file is produced locally by add_x_session.py / export_x_session.py and
holds {"username", "auth_token", "ct0"}. Secrets travel over ssh stdin only, never
argv or stdout.

  add_x_account.py LOGIN             # dry run: validates, shows the plan
  add_x_account.py LOGIN --apply     # backs up, updates host files and the Scweet DB

Steps with --apply:
  1. host: timestamped backups of cookies.json and account-limits.json, then an
     atomic update of both (owner and mode preserved). An existing login is refused.
  2. container: Scweet's own import_accounts_to_db with bootstrap_strategy="none"
     (no HTTP to X) creates the DB row. Refused while any account holds a lease.
Existing accounts are replaced with `python -m x_collector.session_refresh`.
"""
from __future__ import annotations

import argparse
import inspect
import json
import re
import stat
import subprocess
import sys
from pathlib import Path

SESSION_DIR = Path.home() / ".config/social-monitor"
DEFAULT_HOST = "workers-fsn1-01-jump"
DEFAULT_CONTAINER = "platform-social-monitor-social-x-collector-1"
DEFAULT_SECRETS_DIR = "/srv/platform/projects/social-monitor/pipeline/from-do/secrets/x-collector"
CONTAINER_DB = "/var/lib/social-monitor-x/scweet_state.db"
HANDLE = re.compile(r"[A-Za-z0-9_]{1,15}\Z")
SSH_TIMEOUT_S = 120


def load_session(login: str) -> dict[str, str]:
    if not HANDLE.match(login):
        raise SystemExit(f"Invalid X handle: {login!r}")
    path = SESSION_DIR / f"x-session-{login}.json"
    if not path.is_file():
        raise SystemExit(f"No session file: {path}. Create it with add_x_session.py first.")
    if path.stat().st_mode & (stat.S_IRWXG | stat.S_IRWXO):
        raise SystemExit(f"{path} must not be readable by group/others (chmod 600).")
    data = json.loads(path.read_text())
    if str(data.get("username", "")).lower() != login.lower():
        raise SystemExit("username inside the session file does not match LOGIN")
    for key in ("auth_token", "ct0"):
        if not isinstance(data.get(key), str) or not data[key].strip():
            raise SystemExit(f"Session file has no {key}")
    return {"username": login, "auth_token": data["auth_token"].strip(), "ct0": data["ct0"].strip()}


def merge_account(cookies: list, limits: dict, session: dict, limit: dict) -> tuple[list, dict]:
    """Pure merge: append the account to both host files, refuse a duplicate login."""
    login = session["username"].lower()
    if any(str(a.get("username", "")).lower() == login for a in cookies):
        raise ValueError(f"{session['username']} is already in cookies.json")
    accounts = list(limits.get("accounts", []))
    if any(str(a.get("username", "")).lower() == login for a in accounts):
        raise ValueError(f"{session['username']} is already in account-limits.json")
    new_cookies = [*cookies, {"username": session["username"],
                              "cookies": {"auth_token": session["auth_token"], "ct0": session["ct0"]}}]
    new_limits = {**limits, "accounts": [*accounts, {"username": session["username"], **limit}]}
    return new_cookies, new_limits


def build_host_script(session: dict, limit: dict, secrets_dir: str, apply: bool) -> str:
    payload = json.dumps({"session": session, "limit": limit, "dir": secrets_dir, "apply": apply})
    return (
        f"PAYLOAD = {payload!r}\n"
        + inspect.getsource(merge_account)
        + r'''
import json, os, sys, time
P = json.loads(PAYLOAD)
d = P["dir"]
cookies_path, limits_path = f"{d}/cookies.json", f"{d}/account-limits.json"
cookies = json.load(open(cookies_path))
limits = json.load(open(limits_path))
try:
    new_cookies, new_limits = merge_account(cookies, limits, P["session"], P["limit"])
except ValueError as exc:
    sys.exit(f"REFUSED: {exc}")
login = P["session"]["username"].lower()
print(f"accounts now: cookies {len(cookies)} -> {len(new_cookies)}, limits {len(limits.get('accounts', []))} -> {len(new_limits['accounts'])}")
if not P["apply"]:
    print("dry run: nothing written"); sys.exit(0)
stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
for path, data in ((cookies_path, new_cookies), (limits_path, new_limits)):
    st = os.stat(path)
    backup = f"{path}.before-add-{login}.{stamp}"
    fd = os.open(backup, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o400)
    with os.fdopen(fd, "wb") as f:
        f.write(open(path, "rb").read())
    tmp = f"{path}.tmp-{os.getpid()}"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o400)
    with os.fdopen(fd, "w") as f:
        json.dump(data, f, indent=2); f.write("\n")
    os.chown(tmp, st.st_uid, st.st_gid)
    os.replace(tmp, path)
    print("updated", os.path.basename(path), "backup", os.path.basename(backup))
'''
    )


def build_container_script(session: dict) -> str:
    payload = json.dumps(session)
    return (
        f"S = {payload!r}\n"
        + f"DB = {CONTAINER_DB!r}\n"
        + r'''
import json, sqlite3, sys
s = json.loads(S)
con = sqlite3.connect(DB)
busy = con.execute("SELECT username FROM accounts WHERE lease_id IS NOT NULL").fetchall()
if busy:
    sys.exit(f"REFUSED: accounts hold a lease right now: {[b[0] for b in busy]}")
if con.execute("SELECT 1 FROM accounts WHERE lower(username)=?", (s["username"].lower(),)).fetchone():
    sys.exit("REFUSED: account already in the Scweet DB")
con.close()
from Scweet.auth import import_accounts_to_db
n = import_accounts_to_db(
    DB,
    cookies_payload=[{"username": s["username"], "cookies": {"auth_token": s["auth_token"], "ct0": s["ct0"]}}],
    bootstrap_strategy="none",
)
con = sqlite3.connect(DB)
row = con.execute(
    "SELECT id, username, status, cooldown_reason, length(auth_token), length(csrf) "
    "FROM accounts WHERE lower(username)=?", (s["username"].lower(),)).fetchone()
print("processed", n, "row", row)
if row is None or not row[4] or not row[5]:
    sys.exit("FAILED: account row missing or without auth material")
'''
    )


def ssh(host: str, remote_cmd: str, script: str) -> None:
    result = subprocess.run(
        ["ssh", "-o", "ConnectTimeout=15", host, remote_cmd],
        input=script, text=True, capture_output=True, timeout=SSH_TIMEOUT_S, check=False,
    )
    sys.stdout.write(result.stdout)
    if result.returncode != 0:
        sys.stderr.write(result.stderr[-800:])
        raise SystemExit(result.returncode)


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("login")
    p.add_argument("--apply", action="store_true", help="write changes (default: dry run)")
    p.add_argument("--host", default=DEFAULT_HOST)
    p.add_argument("--container", default=DEFAULT_CONTAINER)
    p.add_argument("--secrets-dir", default=DEFAULT_SECRETS_DIR)
    p.add_argument("--daily-requests", type=int, default=10000)
    p.add_argument("--daily-tweets", type=int, default=100000)
    p.add_argument("--priority", type=int, default=50)
    a = p.parse_args()

    session = load_session(a.login)
    limit = {"dailyRequests": a.daily_requests, "dailyTweets": a.daily_tweets, "priority": a.priority}
    print(f"[1/2] host files on {a.host}")
    ssh(a.host, "sudo -n python3 -", build_host_script(session, limit, a.secrets_dir, a.apply))
    if not a.apply:
        print("[2/2] skipped (dry run). Re-run with --apply.")
        return
    print("[2/2] Scweet DB in the container")
    ssh(a.host, f"sudo -n docker exec -i {a.container} python -", build_container_script(session))
    print("done. Next scheduled run will use the account.")


if __name__ == "__main__":
    main()
