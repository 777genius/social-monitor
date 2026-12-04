"""Short-lived peer identity for one exact Prisma attempt.

No CLI is exposed. The caller must hold the release lock, have validated all
admission prerequisites, and persist nonce/UID intent before calling create.
Any uncertain result requires explicit recovery using that same journal.
"""
import os
from pathlib import Path
import pwd
import re
import subprocess

from contract import require


class IdentityLease:
    def __init__(self, nonce, uid):
        require(isinstance(nonce, str) and re.fullmatch(r'[0-9a-f]{24}', nonce)
                and type(uid) is int and 20000 <= uid <= 60000, 'exact-transition-runner-identity')
        self.nonce, self.uid = nonce, uid
        self.role = 'sm_migrate_' + nonce[:16]
        self.marker = 'social-monitor-exact-migration-' + nonce

    @staticmethod
    def command(args, *, data=None, application_name=None, read_only=False):
        env = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LC_ALL': 'C',
               'PGOPTIONS': '-c default_transaction_read_only=' + ('on' if read_only else 'off')}
        identity = {}
        if application_name is not None:
            account = pwd.getpwnam('postgres')
            env['PGAPPNAME'] = application_name
            # Execute psql directly: subprocess.run kills and waits for this
            # child on timeout, rather than leaving a runuser descendant alive.
            identity = {'user': account.pw_uid, 'group': account.pw_gid,
                        'extra_groups': os.getgrouplist('postgres', account.pw_gid)}
        result = subprocess.run(args, input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            text=True, timeout=60, check=False, env=env, **identity)
        require(result.returncode == 0, 'exact-transition-identity-command')
        return result.stdout.strip()

    def sql(self, database, statement):
        require(database in ('postgres', 'social_monitor'), 'exact-transition-identity-command')
        return self.command(['/usr/bin/psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-d', database],
                            data=statement, application_name=self.marker)

    def require_sql_quiescent(self):
        # Killing the client is not proof that its backend has stopped. A
        # pending provisioning transaction can still be invisible in pg_roles.
        count = self.sql('postgres', 'SELECT count(*) FROM pg_stat_activity '
                         f"WHERE application_name = '{self.marker}' AND pid <> pg_backend_pid();")
        require(count == '0', 'exact-transition-identity-busy')

    def role_state(self):
        value = self.sql('postgres', "SELECT rolcanlogin::text || '|' || "
            "coalesce(shobj_description(oid, 'pg_authid'), '') FROM pg_roles "
            f"WHERE rolname = '{self.role}';")
        if not value:
            return None
        fields = value.split('|')
        require(len(fields) == 2 and fields[0] in ('true', 'false') and fields[1] == self.marker,
                'exact-transition-identity-foreign')
        return fields[0] == 'true'

    def sessions(self):
        value = self.sql('postgres', f"SELECT count(*) FROM pg_stat_activity WHERE usename = '{self.role}';")
        require(re.fullmatch(r'[0-9]+', value), 'exact-transition-identity-command')
        return int(value)

    def account(self):
        try:
            value = pwd.getpwnam(self.role)
        except KeyError:
            return None
        require(value.pw_uid == self.uid and value.pw_gid == 65534
                and value.pw_shell in ('/usr/sbin/nologin', '/sbin/nologin')
                and value.pw_dir == '/nonexistent' and value.pw_gecos == self.marker,
                'exact-transition-identity-foreign')
        return value

    def processes(self):
        found = []
        for path in Path('/proc').glob('[0-9]*/status'):
            try:
                lines = path.read_text().splitlines()
            except FileNotFoundError:
                continue
            uid_rows = [line for line in lines if line.startswith('Uid:')]
            require(len(uid_rows) == 1, 'exact-transition-identity-process')
            uids = uid_rows[0].split()[1:]
            require(len(uids) == 4 and all(value.isdigit() for value in uids),
                    'exact-transition-identity-process')
            if str(self.uid) in uids:
                found.append(int(path.parent.name))
        return found

    def available(self):
        require(self.account() is None and self.role_state() is None and self.sessions() == 0
                and not self.processes(), 'exact-transition-identity-in-use')
        try:
            pwd.getpwuid(self.uid)
        except KeyError:
            pass
        else:
            require(False, 'exact-transition-identity-in-use')

    def create(self):
        self.available()
        self.command(['/usr/sbin/useradd', '--no-create-home', '--home-dir', '/nonexistent',
                      '--shell', '/usr/sbin/nologin', '--uid', str(self.uid), '--gid', '65534',
                      '--comment', self.marker, self.role])
        require(self.account() is not None and not self.processes(), 'exact-transition-identity-in-use')
        self.sql('social_monitor', f'''BEGIN;
CREATE ROLE {self.role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
COMMENT ON ROLE {self.role} IS '{self.marker}';
GRANT social_monitor_public_schema_owner TO {self.role} WITH INHERIT FALSE, SET TRUE;
GRANT social_monitor_reader_summary_publication_owner TO {self.role} WITH INHERIT FALSE, SET TRUE;
GRANT CONNECT ON DATABASE social_monitor TO {self.role};
GRANT USAGE ON SCHEMA public TO {self.role};
GRANT SELECT, INSERT, UPDATE ON public._prisma_migrations TO {self.role};
ALTER ROLE {self.role} IN DATABASE social_monitor SET default_transaction_read_only=off;
COMMIT;''')
        require(self.role_state() is True and self.sessions() == 0 and not self.processes(),
                'exact-transition-identity-in-use')

    def cleanup(self):
        self.require_sql_quiescent()
        state = self.role_state()
        if state is not None:
            # First stop new peer logins. Existing sessions are never terminated
            # blindly; their presence leaves the journal unresolved.
            if state:
                self.sql('postgres', f'ALTER ROLE {self.role} NOLOGIN;')
            require(self.sessions() == 0 and not self.processes(), 'exact-transition-identity-busy')
            self.sql('social_monitor', f'''BEGIN;
REVOKE SELECT, INSERT, UPDATE ON public._prisma_migrations FROM {self.role};
REVOKE USAGE ON SCHEMA public FROM {self.role};
REVOKE CONNECT ON DATABASE social_monitor FROM {self.role};
REVOKE social_monitor_public_schema_owner, social_monitor_reader_summary_publication_owner FROM {self.role};
ALTER ROLE {self.role} IN DATABASE social_monitor RESET ALL;
DROP ROLE {self.role};
COMMIT;''')
            require(self.role_state() is None, 'exact-transition-identity-cleanup')
        account = self.account()
        if account is not None:
            require(not self.processes(), 'exact-transition-identity-busy')
            self.command(['/usr/sbin/userdel', self.role])
            require(self.account() is None, 'exact-transition-identity-cleanup')
