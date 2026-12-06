#!/usr/bin/python3 -I
"""Explicit root-local closure of one unknown refresh; does not repeat the call."""
import os
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from contract import Denied, Lock, RUN, SHA, canonical, load_config, require, trusted
from controller import Controller
from host import Host
from x_controller import XRelease


def main(argv):
    try:
        require(os.geteuid() == 0 and sys.flags.isolated, 'x-reconciliation-root')
        require(len(argv) == 3 and all(re.fullmatch(pattern, value)
                for pattern, value in zip((SHA, RUN, RUN), argv)), 'x-reconciliation-binding')
        for path in Path(__file__).parent.iterdir():
            if path.suffix in ('.py', '.sh'):
                trusted(path)
        config = load_config()
        core = Controller(config, Host(config)); core.fence()
        with Lock(core.state / 'controller.lock'):
            require(not (core.state / 'latch.json').exists(), 'latched')
            from exact_migration_fence import check
            check(core, 'x-session-refresh', argv)
            release = XRelease(core); release.host.configuration(); release.initialize()
            result = release.reconcile_refresh(argv[0] + '-' + argv[1], argv[2])
        sys.stdout.buffer.write(canonical(result) + b'\n')
        return 0
    except Denied as error:
        sys.stdout.buffer.write(canonical({'denied': str(error)}) + b'\n')
        return 1
    except Exception:
        sys.stdout.buffer.write(b'{"denied":"invalid-host-state"}\n')
        return 1


if __name__ == '__main__':
    raise SystemExit(main(sys.argv[1:]))
