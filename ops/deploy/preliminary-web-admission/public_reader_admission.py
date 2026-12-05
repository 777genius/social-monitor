#!/usr/bin/env python3
"""Two public GET proxies cloned from the existing ordinary reader boundary."""
import argparse
import fcntl
import os
from pathlib import Path
import re
import sys
from urllib.parse import urlsplit, urlunsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))
from admission import ADMIN, PUBLIC, Refusal, _masked, require, server_span
from bootstrap import CONFIG_ACTIVE, logical_records
from install import MACHINE_ID, digest, exclusive, open_pinned, private_ancestry, recheck_names, run, write_files
from preflight import pin

CONFIG = '/etc/platform/projects/social-monitor/secrets/nginx-default-source.conf'
BOOTSTRAP = '/srv/platform/projects/social-monitor/deploy/private-api/frontend-entrypoint.sh'
CONTAINER = 'platform-social-monitor-frontend-1'
MARKER = '# preliminary-public-reader-admission-v1'
UUID = r'[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'


def transform(original):
    text = original.decode()
    require(MARKER not in text, 'public-reader-already-present')
    start, end = server_span(text, PUBLIC)
    a, b = server_span(text, ADMIN)
    require(end <= a or b <= start, 'public-admin-site-overlap')
    public = text[start:end]
    require(not re.search(r'(?m)^\s*location[^\n{]*preliminary-publication', public), 'public-reader-route-collision')
    match = re.search(r'(?m)^([ \t]*)location = /reader-summaries \{\s*$', public)
    require(match is not None, 'public-reader-template')
    masked = _masked(public)
    stop, depth = match.end(), 1
    while depth and stop < len(masked):
        depth += (masked[stop] == '{') - (masked[stop] == '}');stop += 1
    require(depth == 0, 'public-reader-template-block')
    template = public[match.start():stop]
    passes = re.findall(r'proxy_pass\s+([^;]+);', template)
    require(len(passes) == 1, 'public-reader-template-upstream')
    url = urlsplit(passes[0])
    require(url.scheme == 'http' and url.hostname and url.path == '/reader-summaries' and not
            (url.username or url.password or url.query or url.fragment or '$' in passes[0]), 'public-reader-upstream-shape')
    require(len(re.findall(r'proxy_set_header\s+Authorization\s+"Bearer [^"\r\n]+";', template)) == 1, 'public-reader-existing-bearer')
    base = urlunsplit((url.scheme, url.netloc, '', '', ''))
    indent = match.group(1)
    blocks = []
    for location, upstream in (('location = /preliminary-publication-days {', base + '/preliminary-publication-days'),
                               (f'location ~ "^/preliminary-publications/{UUID}$" {{', base)):
        copied = template.replace('location = /reader-summaries {', location, 1)
        copied = copied.replace('proxy_pass ' + passes[0] + ';', 'proxy_pass ' + upstream + ';', 1)
        copied = copied.replace(location, location + '\n' + indent + '  if ($request_method != GET) { return 405; }', 1)
        blocks.append(copied)
    inserted = indent + MARKER + '\n' + '\n'.join(blocks) + '\n'
    return (text[:start] + public[:match.start()] + inserted + public[match.start():] + text[end:]).encode()


def retarget_config_guard(original, before, after):
    text = original.decode();guards = []
    for a, b, body in logical_records(text):
        if not body.lstrip().startswith('#') and 'sha256sum ' in body and re.search(r'(?<![\w/.-])' + re.escape(CONFIG_ACTIVE) + r'(?![\w/.-])', body):
            require('test ' in body and ' = ' in body and re.findall(r'\b[0-9a-f]{64}\b', body) == [before], 'public-reader-config-guard-pin')
            guards.append((a, b))
    require(len(guards) <= 1, 'public-reader-config-guard-count')
    if not guards:return original
    a, b = guards[0]
    return (text[:a] + text[a:b].replace(before, after, 1) + text[b:]).encode()


def frontend_identity():
    return run(['docker', 'inspect', '-f', '{{.Id}}|{{.Image}}|{{.State.Pid}}|{{.State.StartedAt}}|{{.RestartCount}}', CONTAINER],
               stage='public-reader-frontend-identity')


def install_reader(expected_sha, expected_device, expected_inode, output):
    require(os.geteuid() == 0 and Path('/etc/machine-id').read_text().strip() == MACHINE_ID, 'machine-identity')
    private_ancestry(output.parent);os.mkdir(output, 0o700)
    lock_spec, _ = pin('/var/lib/social-monitor-release/controller.lock');lock, _ = open_pinned(lock_spec)
    descriptors = {}
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        spec, original = pin(CONFIG)
        require(spec['sha256'] == expected_sha and spec['identity'] == [expected_device, expected_inode], 'public-reader-preimage')
        candidate = transform(original)
        boot_spec, boot = pin(BOOTSTRAP);boot_candidate = retarget_config_guard(boot, digest(original), digest(candidate))
        specs, old, new = {'config': spec}, {'config': original}, {'config': candidate}
        if boot_candidate != boot:
            specs['entrypoint'], old['entrypoint'], new['entrypoint'] = boot_spec, boot, boot_candidate
        for name in specs:
            fd, data = open_pinned(specs[name]);descriptors[name] = fd
            require(data == old[name], 'public-reader-source-changed')
            exclusive(output / ('original.' + name), data);exclusive(output / ('candidate.' + name), new[name])
        before = frontend_identity();nginx = ['docker', 'exec', CONTAINER, 'nginx']
        run(nginx + ['-t'], stage='public-reader-original-nginx-test')
        recheck_names(specs, descriptors, old)
        try:
            write_files(descriptors, new)
            run(nginx + ['-t'], stage='public-reader-candidate-nginx-test')
            require(frontend_identity() == before, 'public-reader-frontend-changed')
            recheck_names(specs, descriptors, new)
        except BaseException:
            write_files(descriptors, old);raise
        exclusive(output / 'reload-intent.json', b'{"status":"one-normal-nginx-reload-requested"}\n')
        run(nginx + ['-s', 'reload'], stage='public-reader-nginx-reload')
        require(frontend_identity() == before, 'public-reader-post-reload-frontend-changed')
        recheck_names(specs, descriptors, new)
        exclusive(output / 'receipt.json', b'{"status":"public-reader-reloaded-awaiting-normal-origin-verification"}\n')
    finally:
        for fd in [*descriptors.values(), lock]:os.close(fd)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--expected-sha256', required=True);parser.add_argument('--expected-device', type=int, required=True)
    parser.add_argument('--expected-inode', type=int, required=True);parser.add_argument('--output', required=True)
    args = parser.parse_args()
    try:
        install_reader(args.expected_sha256, args.expected_device, args.expected_inode, Path(args.output))
        print('public-reader-reloaded-awaiting-normal-origin-verification')
    except Refusal as error:print(str(error));raise SystemExit(1)
    except BaseException:print('public-reader-unverified-reconcile-only');raise SystemExit(1)


if __name__ == '__main__':main()
