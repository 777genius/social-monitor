import os, pathlib, re, shutil, socket, subprocess, tempfile, signal, sys, pwd
repo=pathlib.Path(__file__).resolve().parent.parent
configured_bin=os.environ.get('SOURCE_INDEPENDENCE_PG_BIN')
pg=pathlib.Path(configured_bin or subprocess.check_output([os.environ.get('SOURCE_INDEPENDENCE_PG_CONFIG', 'pg_config'), '--bindir'], text=True).strip())
node=shutil.which('node')
if not node: raise RuntimeError('Node.js is required')
root=pathlib.Path(tempfile.mkdtemp(prefix='TEST-source-independence-pg.',dir='/tmp'))
assert re.fullmatch(r'/tmp/TEST-source-independence-pg\.[A-Za-z0-9_]+',str(root)); os.chmod(root,0o700)
data=root/'data'; start_attempted=False; code=1
base={k:v for k,v in os.environ.items() if not k.startswith('PG') and k not in ('DATABASE_URL','SOURCE_INDEPENDENCE_TEST_DATABASE_URL','SOURCE_INDEPENDENCE_TEST_PG_ROOT')}
def run(args,env=base,timeout=120,check=True):
    p=subprocess.Popen(args,cwd=repo,env=env,start_new_session=True)
    try: code=p.wait(timeout)
    except subprocess.TimeoutExpired:
        os.killpg(p.pid,signal.SIGTERM)
        try: p.wait(timeout=10)
        except subprocess.TimeoutExpired: os.killpg(p.pid,signal.SIGKILL); p.wait()
        raise
    if check and code: raise RuntimeError(f'{args[0]} exited {code}')
    return code
try:
    generated_env=dict(base,DATABASE_URL='postgresql://fixture@127.0.0.1:15439/test_source_independence_fixture')
    run([node,'node_modules/prisma/build/index.js','generate','--schema','prisma/schema.prisma'],generated_env)
    with socket.socket() as sock: sock.bind(('127.0.0.1',0)); port=sock.getsockname()[1]
    assert port not in (5432,5433)
    run([str(pg/'initdb'),'-D',str(data),'-A','trust','--no-instructions'])
    start_attempted=True
    run([str(pg/'pg_ctl'),'-D',str(data),'-l',str(root/'postgres.log'),'-o',f'-h 127.0.0.1 -p {port} -k {root}','start'])
    name='test_source_independence_fixture'
    run([str(pg/'createdb'),'-h',str(root),'-p',str(port),name])
    user=pwd.getpwuid(os.getuid()).pw_name; assert re.fullmatch(r'[A-Za-z_][A-Za-z0-9_.-]*',user)
    url=f'postgresql://{user}@127.0.0.1:{port}/{name}'
    env=dict(base,DATABASE_URL=url,SOURCE_INDEPENDENCE_TEST_DATABASE_URL=url,SOURCE_INDEPENDENCE_TEST_PG_ROOT=str(root),SOURCE_INDEPENDENCE_TEST_REQUIRED='1',NODE_OPTIONS='--experimental-vm-modules')
    run([node,'node_modules/prisma/build/index.js','db','push'],env)
    code=run([node,'node_modules/jest/bin/jest.js','--config','test/jest-e2e.config.ts','--runInBand','--no-cache','--runTestsByPath','test/e2e/production-source-independence.e2e-spec.ts'],env,check=False)
    print('E2E_EXIT',code,flush=True)
finally:
    if start_attempted and (data/'postmaster.pid').exists():
        try: run([str(pg/'pg_ctl'),'-D',str(data),'-m','immediate','stop'])
        except Exception as e:
            print('CLUSTER STOP FAILED; retained',root,e,file=sys.stderr)
            root=None
            code=1
    if root is not None:
        if (data/'postmaster.pid').exists():
            print('CLUSTER CLOSURE UNPROVEN; retained',root,file=sys.stderr)
            code=1
        else:
            shutil.rmtree(root)

sys.exit(code)
