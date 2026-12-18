#!/usr/bin/env python3
"""Backfill X posts for missed days through the production collection router.

    x_backfill.py 2026-12-04 2026-12-17              # dry run: shows the plan
    x_backfill.py 2026-12-04 2026-12-17 --apply      # collects until the target is met
    x_backfill.py 2026-12-04 --apply --target 300

How it works (nothing here bypasses the router, its fence or its receipts):
  * a day is split into 6h windows and each window is run through
    `social-monitor-posts-once historical-x-late DAY --segment A B`;
  * a window that already holds >= --window-min posts is skipped, so the tool
    is resumable and safe to run again;
  * X search is limited per account (roughly 48 requests per 15 minutes). Before
    every run the tool waits until enough accounts are out of cooldown, and it
    never starts a run that would still hold the router lock at a four-hour
    slot (00/04/08/12/16/20 UTC);
  * when the aligned windows leave a day under --target, a second pass uses
    windows shifted by 3 hours (posts are de-duplicated by URL).

The pool location comes from the same x-pool.json as add_x_account.py.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import re
import shlex
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import add_x_account as pool  # noqa: E402  (shared config, ssh and terminal helpers)

TENANT = "00000000-0000-7000-8000-000000006101"
WORKSPACE = "00000000-0000-7000-8000-000000006102"
ROUTER = "/usr/local/sbin/social-monitor-posts-once"
SLOT_HOURS = 4
RUN_MINUTES = 12            # admission (~8 min) + collection (~2 min) + margin
ADMISSION_LEAD_S = 6 * 60   # the router spends this long before it touches the collector
MIN_FREE_ACCOUNTS = 2
LOCK_BUSY_EXIT = 75
MAX_EMPTY_WINDOWS = 2
ZERO_STREAK: list[str] = []
FIRST_PASS = [(0, 6), (12, 18), (6, 12), (18, 24)]  # two windows already spread over the day
SECOND_PASS = [(3, 9), (9, 15), (15, 21), (1, 5), (7, 11), (13, 17), (19, 23)]


def remote(args: argparse.Namespace, command: str, script: str = "", timeout: int = 120) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(
            ["ssh", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=30", args.host, command],
            input=script, text=True, capture_output=True, timeout=timeout, check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise pool.ToolError(f"no answer from {args.host} within {timeout}s") from exc


def window_counts(args: argparse.Namespace, days: list[str]) -> dict[tuple[str, int], int]:
    """X posts per (day, hour of day) in UTC from the production database."""
    first, last = days[0], (dt.date.fromisoformat(days[-1]) + dt.timedelta(days=1)).isoformat()
    sql = (
        "SELECT to_char(published_at AT TIME ZONE 'UTC','YYYY-MM-DD'), "
        "extract(hour FROM published_at AT TIME ZONE 'UTC')::int, count(*) "
        f"FROM source_items WHERE provider_key='x-twitter' AND tenant_id='{TENANT}' AND workspace_id='{WORKSPACE}' "
        f"AND published_at >= '{first} 00:00:00+00' AND published_at < '{last} 00:00:00+00' GROUP BY 1,2"
    )
    script = f"runuser -u postgres -- psql -X -qAt -F, -v ON_ERROR_STOP=1 -d social_monitor -c {shlex.quote(sql)}\n"
    result = remote(args, "sudo -n bash -s", script)
    if result.returncode != 0:
        raise pool.ToolError(result.stderr.strip().splitlines()[-1] if result.stderr.strip() else "psql failed")
    counts: dict[tuple[str, int], int] = {}
    for line in result.stdout.splitlines():
        day, hour, number = line.split(",")
        counts[(day, int(hour))] = int(number)
    return counts


def count_in(counts: dict[tuple[str, int], int], day: str, start: int, end: int) -> int:
    return sum(counts.get((day, hour), 0) for hour in range(start, end))


CAPACITY_SCRIPT = r'''
import json, sqlite3, time
db = sqlite3.connect("file:%s?mode=ro" % DB, uri=True)
now = time.time()
rows = db.execute("SELECT username, available_til, lease_id FROM accounts WHERE status = 1").fetchall()
print(json.dumps([[name, max(0.0, (until or 0) - now), bool(lease)] for name, until, lease in rows]))
'''


def accounts_free_in(args: argparse.Namespace) -> list[float]:
    """Seconds until each usable account is out of cooldown, soonest first."""
    script = f"DB = {args.db_path!r}\n" + CAPACITY_SCRIPT
    command = f"sudo -n docker exec -i {shlex.quote(args.container)} python -"
    result = remote(args, command, script)
    if result.returncode != 0:
        raise pool.ToolError(result.stderr.strip().splitlines()[-1] if result.stderr.strip() else "cannot read the pool")
    rows = json.loads(result.stdout.strip().splitlines()[-1])
    return sorted(wait + (60.0 if leased else 0.0) for _, wait, leased in rows)


ADMISSION = "/usr/local/lib/social-monitor/x-late-window/segment-admission.py"


def admissible(args: argparse.Namespace, day: str, start: int, end: int) -> bool:
    """Ask the router's own read-only evidence check, so a refused window costs seconds, not a run."""
    result = remote(args, f"sudo -n python3 -I -B {ADMISSION} {day} {start:02d} {end:02d}")
    return "X_SEGMENT_EVIDENCE_VERIFIED" in result.stdout


LAST_START = [0.0]


def respect_gap(args: argparse.Namespace) -> None:
    wait = LAST_START[0] + args.gap_minutes * 60 - time.time()
    if wait > 0:
        pool.warn("Spacing runs to spare the accounts", f"next run in {int(wait // 60) + 1} min")
        time.sleep(wait)
    LAST_START[0] = time.time()


def seconds_to_next_slot(now: dt.datetime) -> float:
    base = now.replace(minute=0, second=0, microsecond=0)
    hours_ahead = SLOT_HOURS - (base.hour % SLOT_HOURS)
    return (base + dt.timedelta(hours=hours_ahead) - now).total_seconds()


def wait_for_turn(args: argparse.Namespace) -> None:
    """Block until the pool has capacity and the next four-hour slot is far enough away."""
    announced = ""
    while True:
        now = dt.datetime.now(dt.timezone.utc)
        slot_wait = seconds_to_next_slot(now)
        if slot_wait < RUN_MINUTES * 60:
            note = f"next 4-hour slot in {int(slot_wait // 60)} min, waiting until it is done"
            delay = slot_wait + 4 * 60
        else:
            free = accounts_free_in(args)
            needed = min(MIN_FREE_ACCOUNTS, len(free))
            if needed == 0:
                raise pool.ToolError("no usable account in the pool")
            wait = free[needed - 1] - ADMISSION_LEAD_S
            if wait <= 0:
                return
            until = (now + dt.timedelta(seconds=wait + ADMISSION_LEAD_S)).strftime("%H:%M")
            note = f"{needed} account(s) on cooldown, free around {until} UTC"
            delay = min(wait, 120)
        if note != announced:
            pool.warn("Waiting", note)
            announced = note
        time.sleep(max(15, min(delay, 300)))


def run_window(args: argparse.Namespace, day: str, start: int, end: int) -> tuple[int, str]:
    unit = f"sm-xb-{day.replace('-', '')}-{start:02d}-{end:02d}-{int(time.time())}"
    command = (
        f"sudo -n systemd-run --quiet --wait --collect --unit={unit} --property=Type=oneshot "
        f"--property=TimeoutStartSec=60min {ROUTER} historical-x-late {day} --segment {start:02d} {end:02d}"
    )
    result = remote(args, command, timeout=70 * 60)
    log = remote(args, f"sudo -n journalctl -u {unit} --no-pager -o cat | grep -v pam_unix").stdout
    summary = re.findall(r"^posts-only .*$", log, re.MULTILINE)
    refusal = re.findall(r"^.*(?:REFUSED|refused|PRIOR_HISTORY).*$", log, re.MULTILINE)
    return result.returncode, (summary[-1] if summary else (refusal[-1] if refusal else log.strip()[-200:]))


def collect_window(args: argparse.Namespace, day: str, start: int, end: int) -> bool:
    for attempt in range(1, 6):
        respect_gap(args)
        wait_for_turn(args)
        pool.working(f"{day} {start:02d}-{end:02d} UTC: router run (about {RUN_MINUTES} min)")
        code, summary = run_window(args, day, start, end)
        pool.clear_line()
        if code == LOCK_BUSY_EXIT:
            pool.warn("Router busy, trying again in 3 min", f"attempt {attempt}")
            time.sleep(180)
            continue
        if code != 0:
            pool.fail(f"{day} {start:02d}-{end:02d}", f"router exit {code}: {summary[:160]}")
            return False
        status = re.search(r"status=(\S+)", summary)
        got = count_in(window_counts(args, [day]), day, start, end)
        if got < args.window_min:
            ZERO_STREAK.append(day)
            pool.warn(f"{day} {start:02d}-{end:02d}", f"only {got} posts, the pool is probably cooling down or failing")
            if len(ZERO_STREAK) >= MAX_EMPTY_WINDOWS:
                raise pool.ToolError(f"{MAX_EMPTY_WINDOWS} empty windows in a row: stopped before burning more windows "
                                     "(check the account pool, run again later)")
        else:
            ZERO_STREAK.clear()
            pool.ok(f"{day} {start:02d}-{end:02d}", f"{got} posts, {status.group(1) if status else ''}")
        return True
    return False


def day_total(args: argparse.Namespace, day: str) -> int:
    return sum(v for (d, _), v in window_counts(args, [day]).items() if d == day)


def plan_day(args: argparse.Namespace, day: str) -> bool:
    """Collect one day; returns True when the target is met.

    The windows are tried in an order that spreads the posts over the day and stop as
    soon as the target is met; windows the router would refuse are skipped.
    """
    for label, windows, needs_gap in (("aligned 6h windows", FIRST_PASS, False), ("shifted windows", SECOND_PASS, True)):
        if day_total(args, day) >= args.target:
            break
        for start, end in windows:
            if count_in(window_counts(args, [day]), day, start, end) >= args.window_min:
                continue
            if not admissible(args, day, start, end):
                continue
            if not args.apply:
                pool.warn(f"Would collect {day} {start:02d}-{end:02d} UTC", label)
                continue
            if day_total(args, day) >= args.target:
                break
            collect_window(args, day, start, end)
        if not args.apply:
            break
    return day_total(args, day) >= args.target


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("first_day", help="YYYY-MM-DD (UTC)")
    parser.add_argument("last_day", nargs="?", help="YYYY-MM-DD (UTC), default: first_day")
    parser.add_argument("--target", type=int, default=250, help="stop a day at this many X posts (default 250)")
    parser.add_argument("--window-min", type=int, default=40, help="a 6h window with at least this many posts counts as done")
    parser.add_argument("--gap-minutes", type=int, default=30, help="minimum time between two router runs (default 30)")
    parser.add_argument("--apply", action="store_true", help="actually collect (default is a dry run)")
    for key in pool.CONFIG_KEYS:
        parser.add_argument(f"--{key.replace('_', '-')}")
    for key in pool.OPTIONAL_CONFIG_KEYS:
        parser.add_argument(f"--{key.replace('_', '-')}")
    args = parser.parse_args()
    pool.resolve_pool_config(args)
    first = dt.date.fromisoformat(args.first_day)
    last = dt.date.fromisoformat(args.last_day or args.first_day)
    today = dt.datetime.now(dt.timezone.utc).date()
    if last >= today or first > last:
        raise SystemExit("Days must be in the past (UTC) and first_day <= last_day.")
    days = [(last - dt.timedelta(days=n)).isoformat() for n in range((last - first).days + 1)]  # newest first
    ordered = sorted(days)

    print(f"\n{pool.bold('X backfill')}  {pool.dim('->')}  {args.host}")
    mode = "collecting" if args.apply else "dry run (add --apply to collect)"
    print(f"  {len(days)} day(s), target {args.target} posts/day, {mode}")
    before = window_counts(args, ordered)
    results = []
    try:
        for day in days:
            pool.heading(day)
            met = plan_day(args, day)
            results.append((day, met))
    except pool.ToolError as exc:
        pool.fail("Stopped", str(exc))
    except KeyboardInterrupt:
        print(f"\n  {pool.dim('Interrupted. Run again to continue, finished windows are skipped.')}")
    after = window_counts(args, ordered)
    pool.heading("Result")
    for day in ordered:
        was = sum(v for (d, _), v in before.items() if d == day)
        now = sum(v for (d, _), v in after.items() if d == day)
        mark = pool.green("OK") if now >= args.target else pool.yellow("..")
        print(f"  {mark}  {day}  {was:>4} -> {now:>4} posts")


if __name__ == "__main__":
    main()
