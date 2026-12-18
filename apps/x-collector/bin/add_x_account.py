#!/usr/bin/env python3
"""Add one X account to the production x-collector pool from the operator machine.

The session file is produced locally by add_x_session.py / export_x_session.py and
holds {"username", "auth_token", "ct0"}. Secrets travel over ssh stdin only, never
argv or stdout.

  add_x_account.py                   # interactive: asks login, auth_token, ct0 in a loop
  add_x_account.py LOGIN             # dry run from ~/.config/social-monitor/x-session-LOGIN.json
  add_x_account.py LOGIN --apply     # same file, writes to the pool
  add_x_account.py --from-camoufox   # pick a logged-in Camoufox profile; the username is detected

Where the pool lives comes from ~/.config/social-monitor/x-pool.json (keys: host, container,
secrets_dir, db_path) or the matching flags / X_POOL_<KEY> env vars; nothing is hardcoded.
After a successful apply the local session file is deleted (--keep-local keeps it).

Steps with --apply:
  1. host: timestamped backups of cookies.json and account-limits.json, then an
     atomic update (owner and mode preserved). A new login is appended to both files;
     an existing login gets only its cookies replaced (limits are kept).
  2. container: a new login goes through Scweet's own import_accounts_to_db with
     bootstrap_strategy="none" (no HTTP to X); an existing one goes through
     `python -m x_collector.session_refresh`, which verifies the identity and
     respects cooldowns. Refused while any account holds a lease.
"""
from __future__ import annotations

import argparse
import getpass
import inspect
import json
import os
import re
import shlex
import shutil
import sqlite3
import stat
import tempfile
import subprocess
import sys
from pathlib import Path

SESSION_DIR = Path.home() / ".config/social-monitor"
CONFIG_FILE = SESSION_DIR / "x-pool.json"
OPTIONAL_CONFIG_KEYS = {
    "camoufox_data_dir": "Camoufox Profiles data dir (contains profiles.db and profiles/), for --from-camoufox",
}
CONFIG_KEYS = {
    "host": "ssh alias or host that runs the collector",
    "container": "collector container name",
    "secrets_dir": "host directory with cookies.json and account-limits.json",
    "db_path": "Scweet state DB path inside the container",
}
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


def merge_account(cookies: list, limits: dict, session: dict, limit: dict) -> tuple[list, dict, str]:
    """Pure merge. A new login is appended to both files; a known one only gets new cookies."""
    login = session["username"].lower()
    entry = {"username": session["username"],
             "cookies": {"auth_token": session["auth_token"], "ct0": session["ct0"]}}
    known = [i for i, a in enumerate(cookies) if str(a.get("username", "")).lower() == login]
    if len(known) > 1:
        raise ValueError(f"{session['username']} is duplicated in cookies.json")
    accounts = list(limits.get("accounts", []))
    if known:
        updated = list(cookies)
        old = cookies[known[0]]
        updated[known[0]] = {**old, "cookies": {**old.get("cookies", {}), **entry["cookies"]}}
        return updated, limits, "update"
    if any(str(a.get("username", "")).lower() == login for a in accounts):
        raise ValueError(f"{session['username']} is in account-limits.json but not in cookies.json")
    new_limits = {**limits, "accounts": [*accounts, {"username": session["username"], **limit}]}
    return [*cookies, entry], new_limits, "add"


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
    new_cookies, new_limits, mode = merge_account(cookies, limits, P["session"], P["limit"])
except ValueError as exc:
    sys.exit(f"REFUSED: {exc}")
login = P["session"]["username"].lower()
print(f"MODE={mode}")
print(f"accounts now: cookies {len(cookies)} -> {len(new_cookies)}, limits {len(limits.get('accounts', []))} -> {len(new_limits['accounts'])}")
if not P["apply"]:
    print("dry run: nothing written"); sys.exit(0)
stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
for path, data in ((cookies_path, new_cookies), (limits_path, new_limits)):
    if data is limits:  # update mode keeps the limits file untouched
        continue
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


def build_container_script(session: dict, mode: str, db_path: str) -> str:
    payload = json.dumps(session)
    return (
        f"S = {payload!r}\nMODE = {mode!r}\nDB = {db_path!r}\n"
        + r'''
import json, sqlite3, subprocess, sys
s = json.loads(S)
con = sqlite3.connect(DB)
busy = con.execute("SELECT username FROM accounts WHERE lease_id IS NOT NULL").fetchall()
exists = con.execute("SELECT 1 FROM accounts WHERE lower(username)=?", (s["username"].lower(),)).fetchone()
con.close()
if busy:
    sys.exit(f"REFUSED: accounts hold a lease right now: {[b[0] for b in busy]}")
if MODE == "update":
    if not exists:
        sys.exit("REFUSED: account is in cookies.json but not in the Scweet DB")
    r = subprocess.run([sys.executable, "-m", "x_collector.session_refresh", "--username", s["username"]],
                       capture_output=True, text=True, timeout=90)
    print(r.stdout[-600:] or r.stderr[-300:])
    sys.exit(r.returncode)
if exists:
    sys.exit("REFUSED: account already in the Scweet DB")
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


def resolve_pool_config(args: argparse.Namespace) -> None:
    """Flag > X_POOL_<KEY> env var > x-pool.json. No built-in defaults."""
    file_values = json.loads(CONFIG_FILE.read_text()) if CONFIG_FILE.is_file() else {}
    missing = []
    for key in CONFIG_KEYS:
        value = getattr(args, key) or os.environ.get(f"X_POOL_{key.upper()}") or file_values.get(key)
        if not value:
            missing.append(key)
        setattr(args, key, value)
    for key in OPTIONAL_CONFIG_KEYS:
        setattr(args, key, getattr(args, key) or os.environ.get(f"X_POOL_{key.upper()}") or file_values.get(key))
    if missing:
        raise SystemExit(
            f"Pool location is not configured: {', '.join(missing)}.\n"
            f"Put them into {CONFIG_FILE} as JSON, or pass flags / X_POOL_<KEY> env vars.\n"
            + "\n".join(f"  {k}: {v}" for k, v in CONFIG_KEYS.items())
        )


def ssh(host: str, remote_cmd: str, script: str) -> str:
    result = subprocess.run(
        ["ssh", "-o", "ConnectTimeout=15", host, remote_cmd],
        input=script, text=True, capture_output=True, timeout=SSH_TIMEOUT_S, check=False,
    )
    sys.stdout.write(result.stdout)
    if result.returncode != 0:
        sys.stderr.write(result.stderr[-800:])
        raise SystemExit(result.returncode)
    return result.stdout


def save_session(session: dict[str, str]) -> Path:
    """Write the local session file atomically with mode 600 (replaces an older one)."""
    SESSION_DIR.mkdir(parents=True, exist_ok=True)
    path = SESSION_DIR / f"x-session-{session['username']}.json"
    tmp = path.with_suffix(f".tmp{os.getpid()}")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(session, f)
    os.replace(tmp, path)
    return path


def apply_to_pool(args: argparse.Namespace, session: dict[str, str], apply: bool) -> None:
    limit = {"dailyRequests": args.daily_requests, "dailyTweets": args.daily_tweets, "priority": args.priority}
    print(f"[1/2] host files on {args.host}")
    out = ssh(args.host, "sudo -n python3 -", build_host_script(session, limit, args.secrets_dir, apply))
    if not apply:
        print("[2/2] skipped (dry run). Re-run with --apply.")
        return
    mode = "update" if "MODE=update" in out else "add"
    print(f"[2/2] {'session refresh' if mode == 'update' else 'Scweet DB import'} in the container")
    ssh(args.host, f"sudo -n docker exec -i {shlex.quote(args.container)} python -",
        build_container_script(session, mode, args.db_path))
    print("done. The next scheduled run uses the account.")
    if not args.keep_local:
        (SESSION_DIR / f"x-session-{session['username']}.json").unlink(missing_ok=True)
        print("local session file deleted")


def copy_sqlite(source: Path, target: Path) -> None:
    """Copy a live SQLite file with its WAL, otherwise the newest rows are missing."""
    shutil.copy(source, target)
    for suffix in ("-wal", "-shm"):
        sidecar = source.with_name(source.name + suffix)
        if sidecar.is_file():
            shutil.copy(sidecar, target.with_name(target.name + suffix))


def camoufox_x_profiles(data_dir: Path) -> list[dict[str, str]]:
    """Profiles of the Camoufox Profiles app that hold an x.com login (cookies are plain SQLite)."""
    found = []
    with tempfile.TemporaryDirectory() as tmp:
        meta = Path(tmp) / "profiles.db"
        copy_sqlite(data_dir / "profiles.db", meta)
        with sqlite3.connect(meta) as con:
            names = dict(con.execute("SELECT id, name FROM profiles"))
        for folder in sorted((data_dir / "profiles").glob("profile_*")):
            cookies = folder / "cookies.sqlite"
            if not cookies.is_file():
                continue
            copy = Path(tmp) / f"{folder.name}.sqlite"
            copy_sqlite(cookies, copy)
            with sqlite3.connect(copy) as con:
                rows = dict(con.execute(
                    "SELECT name, value FROM moz_cookies WHERE (host = '.x.com' OR host = 'x.com') "
                    "AND name IN ('auth_token', 'ct0')"))
            if rows.get("auth_token") and rows.get("ct0"):
                found.append({"id": folder.name, "name": names.get(folder.name.removeprefix("profile_"), folder.name),
                              "auth_token": rows["auth_token"], "ct0": rows["ct0"]})
    return found


def build_handle_probe_script(session: dict) -> str:
    payload = json.dumps({"auth_token": session["auth_token"], "ct0": session["ct0"]})
    return f"S = {payload!r}\n" + r'''
import json, re, sys
from curl_cffi.requests import Session
s = json.loads(S)
http = Session(impersonate="chrome131", timeout=25)
for name in ("auth_token", "ct0"):
    http.cookies.set(name, s[name], domain=".x.com")
page = http.get("https://x.com/i/jf/", headers={"x-csrf-token": s["ct0"]}).text
handles = set(re.findall(r'"screen_name"\s*:\s*"([A-Za-z0-9_]{1,15})"', page))
print("HANDLE=" + (handles.pop() if len(handles) == 1 else ""))
'''


def detect_handle(args: argparse.Namespace, session: dict) -> str:
    """Ask X, from the collector host (the IP the account will use), whose session this is."""
    try:
        out = ssh(args.host, f"sudo -n docker exec -i {shlex.quote(args.container)} python -",
                  build_handle_probe_script(session))
    except SystemExit:
        return ""
    match = re.search(r"^HANDLE=([A-Za-z0-9_]{1,15})$", out, re.MULTILINE)
    return match.group(1) if match else ""


def from_camoufox(args: argparse.Namespace) -> None:
    if not args.camoufox_data_dir:
        raise SystemExit("Set camoufox_data_dir in x-pool.json (or --camoufox-data-dir).")
    profiles = camoufox_x_profiles(Path(args.camoufox_data_dir).expanduser())
    if not profiles:
        raise SystemExit("No Camoufox profile has an x.com login. Log in to X in a profile first.")
    for number, profile in enumerate(profiles, 1):
        print(f"{number}. {profile['name']}  ({profile['id']})")
    choice = input("Profile number (empty to cancel): ").strip()
    if not choice:
        return
    profile = profiles[int(choice) - 1]
    candidate = {"auth_token": profile["auth_token"], "ct0": profile["ct0"]}
    login = detect_handle(args, candidate)
    if login:
        print(f"detected X username: @{login}")
        override = input("Enter to confirm, or type another username: ").strip().lstrip("@")
    else:
        print("Could not detect the username automatically.")
        override = input(f"X username of '{profile['name']}' (without @): ").strip().lstrip("@")
    login = override or login
    if not HANDLE.match(login):
        raise SystemExit("Invalid handle.")
    session = {"username": login, "auth_token": profile["auth_token"], "ct0": profile["ct0"]}
    print(f"saved locally: {save_session(session)}")
    apply_to_pool(args, session, apply=True)


def interactive(args: argparse.Namespace) -> None:
    while True:
        login = input("X username (without @, empty to finish): ").strip().lstrip("@")
        if not login:
            return
        if not HANDLE.match(login):
            print("Invalid handle, try again.")
            continue
        auth_token = getpass.getpass("auth_token (hidden): ").strip()
        ct0 = getpass.getpass("ct0 (hidden): ").strip()
        if not auth_token or not ct0:
            print("Both auth_token and ct0 are required.")
            continue
        session = {"username": login, "auth_token": auth_token, "ct0": ct0}
        print(f"saved locally: {save_session(session)}")
        try:
            apply_to_pool(args, session, apply=True)
        except SystemExit as exc:
            print(f"not applied to the pool ({exc}); the local file is kept")


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("login", nargs="?", help="omit for interactive mode")
    p.add_argument("--apply", action="store_true", help="write changes (default for LOGIN: dry run)")
    for key, help_text in CONFIG_KEYS.items():
        p.add_argument(f"--{key.replace('_', '-')}", help=help_text)
    p.add_argument("--camoufox-data-dir", help=OPTIONAL_CONFIG_KEYS["camoufox_data_dir"])
    p.add_argument("--from-camoufox", action="store_true", help="take the session from a Camoufox profile")
    p.add_argument("--keep-local", action="store_true", help="keep the local session file after applying")
    p.add_argument("--daily-requests", type=int, default=10000)
    p.add_argument("--daily-tweets", type=int, default=100000)
    p.add_argument("--priority", type=int, default=50)
    a = p.parse_args()
    resolve_pool_config(a)
    if a.from_camoufox:
        from_camoufox(a)
    elif a.login is None:
        interactive(a)
    else:
        apply_to_pool(a, load_session(a.login), a.apply)


if __name__ == "__main__":
    main()
