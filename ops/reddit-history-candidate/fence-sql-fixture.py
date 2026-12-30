"""Emit the exact fence's SQL for an isolated synthetic PostgreSQL role only."""
import importlib.machinery
import importlib.util
import os

loader = importlib.machinery.SourceFileLoader('fence_fixture_sql', '.operator-input/usr/local/sbin/social-monitor-posts-generation-fence')
spec = importlib.util.spec_from_loader(loader.name, loader)
fence = importlib.util.module_from_spec(spec)
loader.exec_module(fence)


class FixtureContained:
    OLD = 'fixture_retired'
    NEW = 'fixture_reddit'

    @staticmethod
    def need(condition, message):
        if not condition:
            raise ValueError(message)


fence.c = FixtureContained()
oid = int(os.environ['FIXTURE_OID'])
print(fence.mutation_sql('fixture_reddit', oid, "LOGIN VALID UNTIL '2099-01-01'"))
print(fence.mutation_sql('fixture_reddit', oid, "NOLOGIN VALID UNTIL '2000-01-01'", terminate=True))
