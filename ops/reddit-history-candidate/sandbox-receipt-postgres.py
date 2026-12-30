import os, pathlib, re, shutil, socket, subprocess, sys, tempfile, uuid
root = pathlib.Path(tempfile.mkdtemp(prefix='TEST-reddit-receipt-pg.', dir='/tmp'))
os.chmod(root, 0o700)
data = root / 'data'
pg = pathlib.Path('/opt/homebrew/opt/postgresql@17/bin')
repo = pathlib.Path(__file__).resolve().parents[2]
env = {k:v for k,v in os.environ.items() if not k.startswith('PG') and k != 'DATABASE_URL'}
started = False
try:
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0)); port = s.getsockname()[1]
    assert port not in (5432, 5433) and re.fullmatch(r'/tmp/TEST-reddit-receipt-pg\.[A-Za-z0-9_]+', str(root))
    def run(args): subprocess.run([str(x) for x in args], env=env, cwd=repo, check=True, timeout=90, stdout=subprocess.DEVNULL)
    run([pg/'initdb', '-D', data, '-A', 'trust', '--no-instructions'])
    run([pg/'pg_ctl', '-D', data, '-l', root/'postgres.log', '-o', f'-h 127.0.0.1 -p {port} -k {root}', 'start']); started = True
    db = 'test_reddit_receipt_' + uuid.uuid4().hex
    run([pg/'createdb', '-h', root, '-p', port, db])
    psql = [pg/'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-h', root, '-p', port, '-d', db]
    for filename in ('sandbox-receipt.sql', 'sandbox-receipt-test.sql', 'sandbox-current-guard.sql', 'native-writer-guard-fixture.sql'):
        run(psql + ['-f', repo/'ops/reddit-history-candidate'/filename])
    run([sys.executable, repo/'ops/reddit-history-candidate/native-writer-guard-test.py', '--socket', root, port, db])
    print('Synthetic receipt attribution tests passed on isolated PostgreSQL 17')
finally:
    if started:
        try: subprocess.run([str(pg/'pg_ctl'), '-D', str(data), '-m', 'immediate', 'stop'], env=env, check=True, timeout=30, stdout=subprocess.DEVNULL)
        except Exception:
            print('Cluster stop failed; retained:', root); root = None
    if root is not None: shutil.rmtree(root)
