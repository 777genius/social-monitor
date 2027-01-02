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
print("MODE", mode)
print("COUNTS", len(cookies), len(new_cookies), len(limits.get("accounts", [])), len(new_limits["accounts"]))
if not P["apply"]:
    print("DRYRUN"); sys.exit(0)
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
    print("BACKUP", os.path.basename(backup))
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
    print("RECEIPT", (r.stdout or r.stderr).strip()[-300:].replace("\n", " "))
    if r.returncode:
        sys.exit("session refresh refused: " + (r.stdout or r.stderr).strip()[-200:].replace("\n", " "))
    con = sqlite3.connect(DB)
    print("POOL", json.dumps(con.execute("SELECT username, status, cooldown_reason FROM accounts ORDER BY id").fetchall()))
    sys.exit(0)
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
if row is None or not row[4] or not row[5]:
    sys.exit("FAILED: account row missing or without auth material")
print("ROW", json.dumps(list(row)))
print("POOL", json.dumps(con.execute("SELECT username, status, cooldown_reason FROM accounts ORDER BY id").fetchall()))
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


USE_COLOR = sys.stdout.isatty() and "NO_COLOR" not in os.environ


def paint(code: str, text: str) -> str:
    return f"\033[{code}m{text}\033[0m" if USE_COLOR else text


def bold(text: str) -> str: return paint("1", text)
def dim(text: str) -> str: return paint("2", text)
def cyan(text: str) -> str: return paint("36", text)
def green(text: str) -> str: return paint("32", text)
def red(text: str) -> str: return paint("31", text)
def yellow(text: str) -> str: return paint("33", text)


def heading(text: str) -> None:
    print(f"\n{bold(cyan('>> ' + text))}")


def ok(text: str, detail: str = "") -> None:
    print(f"  {green('OK')}  {text}" + (f"  {dim(detail)}" if detail else ""))


def warn(text: str, detail: str = "") -> None:
    print(f"  {yellow('!!')}  {text}" + (f"  {dim(detail)}" if detail else ""))


def fail(text: str, detail: str = "") -> None:
    print(f"  {red('XX')}  {bold(text)}" + (f"  {detail}" if detail else ""))


def ask(label: str, hint: str = "") -> str:
    return input(f"  {bold(cyan('>'))} {bold(label)}{(' ' + dim(hint)) if hint else ''} ").strip()


def working(text: str) -> None:
    if USE_COLOR:
        print(f"  {dim('..')}  {dim(text)}", end="\r", flush=True)


def clear_line() -> None:
    if USE_COLOR:
        print("\033[2K", end="\r", flush=True)


def status_label(status: int, reason: str | None) -> str:
    if status == 1 and not reason:
        return green("ready")
    if status == 423:
        return red("locked (unlock at x.com/account/access)")
    return yellow(f"{reason or 'status ' + str(status)}")


def show_pool(rows: list, highlight: str) -> None:
    print(f"\n  {bold('Pool now')}")
    for number, (name, status, reason) in enumerate(rows, 1):
        mark = bold(cyan(f"@{name}")) if name.lower() == highlight.lower() else f"@{name}"
        print(f"   {dim(str(number))}  {mark:<28} {status_label(status, reason)}")


def line_value(output: str, key: str) -> str | None:
    match = re.search(rf"^{key}(?: (.*))?$", output, re.MULTILINE)
    return (match.group(1) or "") if match else None


class ToolError(Exception):
    """A step failed; the message is shown to the operator as is."""


def ssh(host: str, remote_cmd: str, script: str) -> str:
    try:
        result = subprocess.run(
            ["ssh", "-o", "ConnectTimeout=15", host, remote_cmd],
            input=script, text=True, capture_output=True, timeout=SSH_TIMEOUT_S, check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise ToolError(f"no answer from {host} within {SSH_TIMEOUT_S}s") from exc
    if result.returncode != 0:
        lines = [line for line in result.stderr.strip().splitlines() if line.strip()]
        raise ToolError(lines[-1] if lines else f"ssh exited with {result.returncode}")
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
    login = session["username"]
    limit = {"dailyRequests": args.daily_requests, "dailyTweets": args.daily_tweets, "priority": args.priority}
    heading(f"{'Adding' if apply else 'Dry run for'} @{login}")
    try:
        working(f"Updating pool files on {args.host}")
        out = ssh(args.host, "sudo -n python3 -", build_host_script(session, limit, args.secrets_dir, apply))
        clear_line()
    except ToolError as exc:
        clear_line()
        fail("Host files", str(exc))
        raise
    mode = (line_value(out, "MODE") or "").strip() or "add"
    counts = (line_value(out, "COUNTS") or "").split()
    if mode == "update":
        detail = "known account, cookies replaced, limits kept"
    else:
        detail = f"cookies {counts[0]} -> {counts[1]} | limits {counts[2]} -> {counts[3]}" if len(counts) == 4 else ""
    if not apply:
        warn("Dry run, nothing written", f"would {'refresh' if mode == 'update' else 'add'} @{login}: {detail}")
        print(f"\n  {dim('Run with --apply to write.')}")
        return
    backup = line_value(out, "BACKUP")
    ok("Host files updated", detail + (f" | backup {backup}" if backup else ""))
    try:
        working("Importing into the Scweet database" if mode == "add" else "Verifying the new session")
        out = ssh(args.host, f"sudo -n docker exec -i {shlex.quote(args.container)} python -",
                  build_container_script(session, mode, args.db_path))
        clear_line()
    except ToolError as exc:
        clear_line()
        fail("Pool database", str(exc))
        raise
    row = json.loads(line_value(out, "ROW") or "null")
    if row:
        ok("Pool database", f"id {row[0]} | status {row[2]} | auth token and csrf stored")
    else:
        ok("Session refreshed", (line_value(out, "RECEIPT") or "")[:120])
    if not args.keep_local:
        (SESSION_DIR / f"x-session-{login}.json").unlink(missing_ok=True)
        ok("Local session file deleted")
    show_pool(json.loads(line_value(out, "POOL") or "[]"), login)
    print(f"\n  {green(bold('Done.'))} The next scheduled run will use @{login}.\n")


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
    except ToolError:
        return ""
    match = re.search(r"^HANDLE=([A-Za-z0-9_]{1,15})$", out, re.MULTILINE)
    return match.group(1) if match else ""


def banner(args: argparse.Namespace) -> None:
    print(f"\n{bold('X account pool')}  {dim('->')}  {args.host}")


def from_camoufox(args: argparse.Namespace) -> None:
    banner(args)
    if not args.camoufox_data_dir:
        raise SystemExit("Set camoufox_data_dir in x-pool.json (or --camoufox-data-dir).")
    profiles = camoufox_x_profiles(Path(args.camoufox_data_dir).expanduser())
    if not profiles:
        fail("No Camoufox profile has an X login", "log in to X in a profile, close it, run again")
        return
    heading("Camoufox profiles with an X login")
    for number, profile in enumerate(profiles, 1):
        print(f"   {bold(cyan(str(number)))}  {bold(profile['name']):<44} {dim(profile['id'])}")
    print()
    choice = ask("Profile number", "(Enter to cancel)")
    if not choice:
        return
    if not choice.isdigit() or not 1 <= int(choice) <= len(profiles):
        fail("Not a valid profile number", choice)
        return
    profile = profiles[int(choice) - 1]
    working("Asking X whose session this is")
    login = detect_handle(args, {"auth_token": profile["auth_token"], "ct0": profile["ct0"]})
    clear_line()
    if login:
        ok("Detected account", f"@{login}")
        login = ask("Username", f"[{login}] Enter to confirm").lstrip("@") or login
    else:
        warn("Could not detect the username")
        login = ask("Username of this account", "(without @)").lstrip("@")
    if not HANDLE.match(login):
        fail("Invalid X username", login)
        return
    session = {"username": login, "auth_token": profile["auth_token"], "ct0": profile["ct0"]}
    save_session(session)
    ok("Session read from the profile", profile["name"])
    apply_to_pool(args, session, apply=True)


def interactive(args: argparse.Namespace) -> None:
    banner(args)
    print(dim("  Paste values copied from the browser (DevTools > Application > Cookies > x.com)."))
    while True:
        print()
        login = ask("X username", "(without @, Enter to finish)").lstrip("@")
        if not login:
            return
        if not HANDLE.match(login):
            fail("Invalid X username", login)
            continue
        auth_token = getpass.getpass(f"  {bold(cyan('>'))} {bold('auth_token')} {dim('(hidden)')} ").strip()
        ct0 = getpass.getpass(f"  {bold(cyan('>'))} {bold('ct0')} {dim('(hidden)')} ").strip()
        if not auth_token or not ct0:
            fail("Both auth_token and ct0 are required")
            continue
        session = {"username": login, "auth_token": auth_token, "ct0": ct0}
        save_session(session)
        try:
            apply_to_pool(args, session, apply=True)
        except ToolError:
            warn("Not applied to the pool", "the local session file is kept, run again later")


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
    try:
        if a.from_camoufox:
            from_camoufox(a)
        elif a.login is None:
            interactive(a)
        else:
            apply_to_pool(a, load_session(a.login), a.apply)
    except ToolError:
        raise SystemExit(1)
    except (KeyboardInterrupt, EOFError):
        print(f"\n  {dim('Cancelled.')}")


if __name__ == "__main__":
    main()
