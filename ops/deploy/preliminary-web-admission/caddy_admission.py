#!/usr/bin/env python3
"""One admin Caddy guard update; no credential or frontend-container changes."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import sys
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))
from admission import ADMIN, PATHS, WITHDRAW_PATH, Refusal, _masked, require
from install import MACHINE_ID, exclusive, open_pinned, private_ancestry, recheck_names, run, write_fd
from preflight import pin

PROJECT = '/etc/caddy/projects/social-monitor.caddy'
MAIN = '/etc/caddy/Caddyfile'
BINARY = '/usr/bin/caddy'
MARKER = '# preliminary-caddy-admin-admission-v1'
GUARD = re.compile(r'(?m)^([ \t]*)@non_read\s*\{\n[ \t]*not method GET HEAD OPTIONS[ \t]*\n[ \t]*\}')
WRITE_PATH = '^(' + '|'.join(PATHS) + '|' + WITHDRAW_PATH + ')$'
JSON_HEADER = r'(?i)^application/json(?:;\s*charset=utf-8)?$'


def admin_site_span(text):
    masked = _masked(text)
    sites = []
    for match in re.finditer(r'(?m)^([^\n{}#]+)\{', masked):
        header = text[match.start():match.end() - 1].strip()
        addresses = re.split(r'[,\s]+', header)
        hosts = [urlsplit(a if '://' in a else '//' + a).hostname for a in addresses]
        prefix = masked[:match.start()]
        if ADMIN not in hosts or prefix.count('{') != prefix.count('}'):
            continue
        require(hosts == [ADMIN], 'caddy-admin-site-must-be-exclusive')
        end, depth = match.end(), 1
        while depth and end < len(masked):
            depth += (masked[end] == '{') - (masked[end] == '}')
            end += 1
        require(depth == 0, 'caddy-site-block')
        sites.append((match.start(), end))
    require(len(sites) == 1, 'caddy-admin-site-count')
    return sites[0]


def transform(original):
    text = original.decode('utf-8')
    require(MARKER not in text, 'caddy-admission-already-present')
    start, end = admin_site_span(text)
    block = text[start:end]
    structure = _masked(block)
    guards = [m for m in GUARD.finditer(block) if structure[m.start():m.start() + len(m.group(0))].lstrip().startswith('@non_read')
              and structure[:m.start()].count('{') - structure[:m.start()].count('}') == 1]
    require(len(guards) == 1, 'caddy-admin-read-guard')
    selected = guards[0]
    indent = selected.group(1)
    replacement = '\n'.join(indent + line for line in (
        MARKER, '@non_read {', '  not method GET HEAD OPTIONS', '  not {', '    method POST',
        f'    path_regexp preliminary_write `{WRITE_PATH}`', f'    header Origin https://{ADMIN}',
        f'    header_regexp preliminary_json Content-Type `{JSON_HEADER}`', '  }', '}'))
    return (text[:start] + block[:selected.start()] + replacement + block[selected.end():] + text[end:]).encode()


def adapted(binary, path):
    data = run([binary, 'adapt', '--config', str(path), '--adapter', 'caddyfile'], stage='caddy-adapt')
    return json.loads(data)


def verify_compiled_policy(model, expected_path=WRITE_PATH):
    matches = []
    def visit(node, hosts=None):
        if isinstance(node, dict):
            route_matches = node.get('match')
            if isinstance(route_matches, list):
                scopes = [s['host'] for s in route_matches if isinstance(s, dict) and 'host' in s]
                if scopes:
                    hosts = scopes[0] if len(scopes) == 1 else None
            sets = node.get('not')
            if isinstance(sets, list) and any(isinstance(s, dict) and s.get('method') == ['POST'] for s in sets):
                post = [s for s in sets if isinstance(s, dict) and s.get('method') == ['POST']]
                if len(post) == 1 and post[0].get('path_regexp', {}).get('pattern') == expected_path:
                    require(hosts == [ADMIN], 'caddy-compiled-admission-host')
                    matches.append(sets)
            for value in node.values():visit(value, hosts)
        elif isinstance(node, list):
            for value in node:visit(value, hosts)
    visit(model)
    require(len(matches) == 1 and len(matches[0]) == 2, 'caddy-compiled-admission-count')
    read, post = matches[0]
    require(read == {'method': ['GET', 'HEAD', 'OPTIONS']} and post.get('header') == {'Origin': ['https://' + ADMIN]}
            and post.get('header_regexp', {}).get('Content-Type', {}).get('pattern') == JSON_HEADER,
            'caddy-compiled-admission-policy')


def install_edge(expected_sha, expected_device, expected_inode, output):
    require(os.geteuid() == 0 and Path('/etc/machine-id').read_text().strip() == MACHINE_ID, 'machine-identity')
    private_ancestry(output.parent)
    os.mkdir(output, 0o700)
    lock_spec, _ = pin('/var/lib/social-monitor-release/controller.lock')
    lock, _ = open_pinned(lock_spec)
    fd = None
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        spec, original = pin(PROJECT)
        require(spec['sha256'] == expected_sha and spec['identity'] == [expected_device, expected_inode], 'caddy-project-preimage')
        fd, retained = open_pinned(spec)
        require(retained == original, 'caddy-project-changed')
        candidate = transform(original)
        exclusive(output / 'original.caddy', original)
        exclusive(output / 'candidate.caddy', candidate)
        verify_compiled_policy(adapted(BINARY, output / 'candidate.caddy'))
        run([BINARY, 'validate', '--config', str(output / 'candidate.caddy'), '--adapter', 'caddyfile'], stage='caddy-candidate-validate')
        recheck_names({'edge': spec}, {'edge': fd}, {'edge': original})
        try:
            write_fd(fd, candidate)
            recheck_names({'edge': spec}, {'edge': fd}, {'edge': candidate})
            verify_compiled_policy(adapted(BINARY, MAIN))
            run([BINARY, 'validate', '--config', MAIN, '--adapter', 'caddyfile'], stage='caddy-main-validate')
            recheck_names({'edge': spec}, {'edge': fd}, {'edge': candidate})
        except BaseException:
            write_fd(fd, original)
            recheck_names({'edge': spec}, {'edge': fd}, {'edge': original})
            raise
        exclusive(output / 'reload-intent.json', b'{"status":"one-normal-caddy-reload-requested"}\n')
        run(['systemctl', 'reload', 'caddy.service'], stage='caddy-reload')
        recheck_names({'edge': spec}, {'edge': fd}, {'edge': candidate})
        exclusive(output / 'receipt.json', b'{"status":"caddy-reloaded-awaiting-normal-origin-verification"}\n')
    finally:
        if fd is not None:os.close(fd)
        os.close(lock)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--expected-sha256', required=True)
    parser.add_argument('--expected-device', type=int, required=True)
    parser.add_argument('--expected-inode', type=int, required=True)
    parser.add_argument('--output', required=True)
    args = parser.parse_args()
    try:
        install_edge(args.expected_sha256, args.expected_device, args.expected_inode, Path(args.output))
        print('caddy-reloaded-awaiting-normal-origin-verification')
    except Refusal as error:
        print(str(error));raise SystemExit(1)
    except BaseException:
        print('caddy-maintenance-unverified-reconcile-only');raise SystemExit(1)


if __name__ == '__main__':main()
