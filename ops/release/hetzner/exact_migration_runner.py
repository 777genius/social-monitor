"""Bounded Prisma execution; this module grants no migration authority.

The caller owns the release lock, journal, dedicated role lifecycle and
independent before/after database observation. A failed or interrupted call is
an uncertain outcome and must never be automatically retried.
"""
from pathlib import Path
import pwd
import re
import stat
import subprocess

from contract import DIGEST, require

ROLE = re.compile(r'sm_migrate_[0-9a-f]{16}\Z')
NONCE = re.compile(r'[0-9a-f]{24}\Z')
LABEL = 'io.social-monitor.exact-migration'


class PrismaRunner:
    def __init__(self, image, revision, run_id, role, nonce, socket_dir, *, uid, docker='/usr/bin/docker'):
        require(re.fullmatch(DIGEST, image or '') and re.fullmatch(r'[0-9a-f]{40}', revision or '')
                and re.fullmatch(r'[1-9][0-9]{0,19}', run_id or ''), 'exact-transition-runner-binding')
        require(ROLE.fullmatch(role or '') and NONCE.fullmatch(nonce or '')
                and type(uid) is int and 20000 <= uid <= 60000, 'exact-transition-runner-identity')
        self.image, self.revision, self.run_id = image, revision, run_id
        self.role, self.nonce = role, nonce
        self.uid = uid
        self.socket_dir, self.docker = Path(socket_dir), docker
        require(re.fullmatch(r'/[A-Za-z0-9_./-]+', str(self.socket_dir)) and
                '..' not in self.socket_dir.parts, 'exact-transition-runner-socket')
        self.name = 'sm-prisma-migration-' + nonce

    def command(self, args, *, timeout=30, capture=True):
        return subprocess.run([self.docker, *args], stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, timeout=timeout, check=False, text=True,
            env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'HOME': '/nonexistent',
                 'LC_ALL': 'C', 'DOCKER_HOST': 'unix:///var/run/docker.sock'})

    def image_identity(self):
        result = self.command(['image', 'inspect', '--format',
            '{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}} '
            '{{index .Config.Labels "social-monitor.ci-run-id"}}', self.image])
        require(result.returncode == 0 and result.stdout.strip() ==
                f'{self.image} {self.revision} {self.run_id}', 'exact-transition-runner-image')

    def identity(self):
        account = pwd.getpwnam(self.role)
        require(account.pw_uid == self.uid and account.pw_gid == 65534
                and account.pw_shell in ('/usr/sbin/nologin', '/sbin/nologin'),
                'exact-transition-runner-identity')
        directory = self.socket_dir.stat()
        socket = (self.socket_dir / '.s.PGSQL.5432').lstat()
        require(self.socket_dir.is_absolute() and self.socket_dir.resolve(strict=True) == self.socket_dir
                and stat.S_ISDIR(directory.st_mode)
                and stat.S_ISSOCK(socket.st_mode) and socket.st_uid == directory.st_uid
                and not directory.st_mode & 0o002, 'exact-transition-runner-socket')
        return account.pw_uid, account.pw_gid

    def owned(self):
        # A unique name is chosen before docker creates anything. Inspect label
        # and image even if the create client died before returning its ID.
        listing = self.command(['ps', '-aq', '--no-trunc', '--filter', 'name=^/' + self.name + '$'])
        require(listing.returncode == 0, 'exact-transition-runner-cleanup')
        ids = listing.stdout.splitlines()
        require(len(ids) <= 1 and all(re.fullmatch(r'[0-9a-f]{64}', value) for value in ids),
                'exact-transition-runner-cleanup')
        if ids:
            inspected = self.command(['inspect', '--format',
                '{{.Id}} {{.Image}} {{index .Config.Labels "' + LABEL + '"}}', ids[0]])
            require(inspected.returncode == 0 and inspected.stdout.strip() ==
                    f'{ids[0]} {self.image} {self.nonce}', 'exact-transition-runner-foreign-container')
            return ids[0]
        return None

    def cleanup(self):
        ident = self.owned()
        if ident is not None:
            removed = self.command(['rm', '-f', ident], timeout=30)
            require(removed.returncode == 0, 'exact-transition-runner-cleanup')
        after = self.command(['ps', '-aq', '--no-trunc', '--filter', 'name=^/' + self.name + '$'])
        require(after.returncode == 0 and not after.stdout.strip(), 'exact-transition-runner-cleanup')

    def run(self, timeout=600):
        """Run once after caller has durably recorded intent and provisioned identity."""
        require(type(timeout) is int and 1 <= timeout <= 600, 'exact-transition-runner-timeout')
        uid, gid = self.identity()
        self.image_identity()
        before = self.command(['ps', '-aq', '--no-trunc', '--filter', 'name=^/' + self.name + '$'])
        require(before.returncode == 0 and not before.stdout.strip(), 'exact-transition-runner-name')
        args = ['create', '--pull', 'never', '--rm', '--name', self.name, '--label', LABEL + '=' + self.nonce,
                '--network', 'none', '--read-only', '--cpus', '0.5', '--memory', '1g',
                '--pids-limit', '64', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
                '--user', f'{uid}:{gid}', '--tmpfs', f'/tmp:rw,nosuid,nodev,uid={uid},gid={gid},mode=700',
                '--mount', f'type=bind,source={self.socket_dir},target=/sock,readonly',
                '--workdir', '/app', '-e', 'HOME=/tmp',
                '-e', f'DATABASE_URL=postgresql://{self.role}@localhost:5432/social_monitor?host=/sock',
                '--entrypoint', 'node', self.image, '/app/node_modules/prisma/build/index.js',
                'migrate', 'deploy', '--schema', 'prisma/schema.prisma']
        try:
            created = self.command(args, timeout=60)
            ident = created.stdout.strip()
            require(created.returncode == 0 and re.fullmatch(r'[0-9a-f]{64}', ident)
                    and self.owned() == ident, 'exact-transition-runner-create')
            result = self.command(['start', '--attach', ident], timeout=timeout, capture=False)
            require(result.returncode == 0, 'exact-transition-runner-failed')
        finally:
            self.cleanup()
