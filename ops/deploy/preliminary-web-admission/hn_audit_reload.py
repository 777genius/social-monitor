#!/usr/bin/env python3
"""One route-only HN policy component update; no provisioning or recreation."""
import argparse
import json
import re
from pathlib import Path
import sys
sys.path.insert(0, str(Path(__file__).resolve().parent))
from admission import Refusal, require
import caddy_admission as edge
import hn_audit_admission as policy
from install import digest, mounted_readonly, run
from preflight import pin
from public_reader_admission import BOOTSTRAP, CONFIG, CONTAINER, retarget_config_guard
import route_reload

def expected(path, sha, device, inode):
    spec, raw = pin(path)
    require(spec['sha256'] == sha and spec['identity'] == [device, inode], 'hn-policy-preimage')
    return spec, raw

class Nginx:
    NAME = 'hn-nginx'
    candidate_sha256 = None
    @staticmethod
    def prepare(sha, device, inode):
        spec, raw = expected(CONFIG, sha, device, inode)
        candidate = policy.nginx(raw)
        Nginx.candidate_sha256 = digest(candidate)
        boot_spec, boot = pin(BOOTSTRAP)
        boot_candidate = retarget_config_guard(boot, digest(raw), digest(candidate))
        specs, old, new = {'config': spec}, {'config': raw}, {'config': candidate}
        if boot_candidate != boot:
            specs['entrypoint'], old['entrypoint'], new['entrypoint'] = boot_spec, boot, boot_candidate
        return specs, old, new
    @staticmethod
    def identity():
        raw = run(['docker', 'inspect', '-f',
          '{{.Id}}|{{.Image}}|{{.State.Status}}|{{.State.Pid}}|{{.State.StartedAt}}|{{.RestartCount}}|{{json .Mounts}}', CONTAINER], stage='hn-nginx-identity')
        fields = raw.decode().strip().split('|', 6)
        require(len(fields) == 7 and re.fullmatch('[a-f0-9]{64}', fields[0]) and
          fields[1].startswith('sha256:') and fields[2] == 'running' and fields[3].isdigit() and
          int(fields[3]) > 0 and fields[5].isdigit(), 'hn-nginx-runtime')
        mounts = json.loads(fields[6])
        require(mounted_readonly(mounts, CONFIG, '/etc/nginx/conf.d/default.conf') and
          mounted_readonly(mounts, BOOTSTRAP, '/run/bootstrap/frontend-entrypoint.sh'), 'hn-nginx-source-mounts')
        return raw
    @staticmethod
    def validate_before(output):
        Nginx.active_config(digest((output / 'original.config').read_bytes()))
        run(['docker', 'exec', CONTAINER, 'nginx', '-t'], stage='hn-nginx-original-test')
    @staticmethod
    def validate_after():
        Nginx.active_config(Nginx.candidate_sha256)
        run(['docker', 'exec', CONTAINER, 'nginx', '-t'], stage='hn-nginx-candidate-test')
    @staticmethod
    def active_config(expected_sha256):
        raw = run(['docker', 'exec', CONTAINER, 'sha256sum', '/etc/nginx/conf.d/default.conf'], stage='hn-nginx-active-config-sha')
        require(raw.decode().split() == [expected_sha256, '/etc/nginx/conf.d/default.conf'], 'hn-nginx-active-source-diverged')
    @staticmethod
    def reload():
        run(['docker', 'exec', CONTAINER, 'nginx', '-s', 'reload'], stage='hn-nginx-reload')

class Caddy:
    NAME = 'hn-caddy'
    candidate_write_path = None
    @staticmethod
    def prepare(sha, device, inode):
        Caddy.candidate_write_path = None
        spec, raw = expected(edge.PROJECT, sha, device, inode)
        candidate, selected_path = policy.caddy_with_path(raw)
        Caddy.candidate_write_path = selected_path
        return {'caddy': spec}, {'caddy': raw}, {'caddy': candidate}
    @staticmethod
    def identity():
        raw = run(['systemctl', 'show', 'caddy.service', '--property=MainPID,ActiveState,ExecMainStartTimestampMonotonic'], stage='hn-caddy-identity')
        fields = dict(line.split('=', 1) for line in raw.decode().splitlines())
        require(fields.get('ActiveState') == 'active' and fields.get('MainPID', '').isdigit() and
          int(fields['MainPID']) > 0 and fields.get('ExecMainStartTimestampMonotonic', '').isdigit() and
          int(fields['ExecMainStartTimestampMonotonic']) > 0, 'hn-caddy-runtime')
        return raw
    @staticmethod
    def validate_before(output):
        require(Caddy.candidate_write_path in (policy.WRITE_PATH, policy.LEGACY_WRITE_PATH), 'hn-caddy-unbound-policy')
        candidate = output / 'candidate.caddy'
        edge.verify_compiled_policy(edge.adapted(edge.BINARY, candidate), Caddy.candidate_write_path)
        run([edge.BINARY, 'validate', '--config', str(candidate), '--adapter', 'caddyfile'], stage='hn-caddy-candidate-validate')
    @staticmethod
    def validate_after():
        require(Caddy.candidate_write_path in (policy.WRITE_PATH, policy.LEGACY_WRITE_PATH), 'hn-caddy-unbound-policy')
        edge.verify_compiled_policy(edge.adapted(edge.BINARY, edge.MAIN), Caddy.candidate_write_path)
        run([edge.BINARY, 'validate', '--config', edge.MAIN, '--adapter', 'caddyfile'], stage='hn-caddy-main-validate')
    @staticmethod
    def reload():
        run(['systemctl', 'reload', 'caddy.service'], stage='hn-caddy-reload')

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--component', choices=('nginx', 'caddy'), required=True)
    parser.add_argument('--expected-sha256')
    parser.add_argument('--expected-device', type=int)
    parser.add_argument('--expected-inode', type=int)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--reconcile-read-only', action='store_true')
    args = parser.parse_args()
    try:
        if args.reconcile_read_only:
            print(json.dumps(route_reload.reconcile(args.output), sort_keys=True))
        else:
            require(args.expected_sha256 is not None and re.fullmatch('[0-9a-f]{64}', args.expected_sha256) and
              args.expected_device is not None and args.expected_inode is not None, 'hn-policy-expected-pins')
            route_reload.install(Nginx if args.component == 'nginx' else Caddy,
              args.expected_sha256, args.expected_device, args.expected_inode, args.output)
            print('hn-component-reloaded-awaiting-normal-origin-verification')
    except Refusal as error:
        print(str(error));raise SystemExit(1)
    except BaseException:
        print('hn-policy-unverified-reconcile-only');raise SystemExit(1)

if __name__ == '__main__':main()
