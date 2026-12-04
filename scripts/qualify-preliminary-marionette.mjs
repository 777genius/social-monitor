import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { accessSync, appendFileSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

// Synthetic page/store evidence only. The local executor compiled this fixture,
// but its browser target crashed; full Chrome then failed socket() with EPERM.
// That local attempt was not a visual PASS. This gate requires live CI evidence.
const root = resolve(import.meta.dirname, '..');
const execute = promisify(execFile);
const readyText = ['Published preliminary summary', 'Synthetic review', 'Synthetic reviewed claim.',
  'Incomplete coverage', 'Not assessed by Jev', 'example.test · Source 1'];

export function assertChromePackage(stat, owner, manifest, checksum) {
  assert.ok(stat.isFile(), 'Runner Chrome must be a regular executable');
  assert.equal(stat.uid, 0, 'Use the root-owned Chrome from the runner image');
  assert.equal(owner.trim(), 'google-chrome-stable: /opt/google/chrome/chrome');
  const entries = manifest.split('\n').filter((line) => /\sopt\/google\/chrome\/chrome$/.test(line));
  assert.equal(entries.length, 1, 'Require exactly one installed Chrome executable checksum');
  assert.match(entries[0], /^[a-f0-9]{32} {2}opt\/google\/chrome\/chrome$/);
  assert.equal(checksum.trim(), entries[0].replace('  opt/', '  /opt/'), 'Installed Chrome executable checksum differs');
}

export function redact(text) {
  return String(text).replace(/(?:https?|wss?):\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?[^\s"'<>]*/g,
    (url) => /^http:\/\/127\.0\.0\.1:53217\/?$/.test(url) ? url : '[local-debug-endpoint]');
}

export function assertTexts(elements, required, absent = []) {
  for (const text of required) assert.ok(elements.includes(`Text: "${text}"`), `Missing visible text: ${text}`);
  for (const text of absent) assert.ok(!elements.includes(`Text: "${text}"`), `Stale visible text: ${text}`);
}

export function assertFixtureLogs(logs) {
  assert.deepEqual(logs.match(/Synthetic read [^\r\n]*/g), ['Synthetic read 1: published',
    'Synthetic read 2: forbidden', 'Synthetic read 3: missing', 'Synthetic read 4: published']);
  assert.equal((logs.match(/Synthetic source callback: https:\/\/example\.test\/source/g) ?? []).length, 1);
  assert.doesNotMatch(logs, /Synthetic Flutter error:/);
}

export function assertPng(bytes, width, height) {
  assert.ok(bytes.length > 1024, 'Screenshot is missing or too small');
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'Screenshot must be PNG');
  assert.equal(bytes.toString('ascii', 12, 16), 'IHDR');
  assert.equal(bytes.readUInt32BE(16), width, 'Screenshot width differs from the requested viewport');
  assert.equal(bytes.readUInt32BE(20), height, 'Screenshot height differs from the requested viewport');
  assert.equal(bytes.subarray(-12).toString('hex'), '0000000049454e44ae426082', 'Truncated PNG');
}

export function assertDistinctStates(images) {
  assert.equal(images.length, 3, 'Require published, forbidden and missing screenshots');
  for (let i = 0; i < 3; i += 1) for (let j = i + 1; j < 3; j += 1)
    assert.ok(!images[i].equals(images[j]), 'Different UI states produced identical screenshots');
}

async function availablePort(port) {
  const server = createServer();
  await new Promise((resolvePort, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolvePort); });
  const assigned = server.address().port;
  await new Promise((done) => server.close(done));
  return assigned;
}

// CDP is used only to resize the one page in our launched Chrome. All UI
// observations, actions and screenshots go through the pinned Marionette CLI.
async function openViewport(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(5000) });
  assert.ok(response.ok, 'Owned Chrome debug endpoint unavailable');
  const pages = (await response.json()).filter((page) => page.type === 'page' &&
    page.url.startsWith('http://127.0.0.1:53217/'));
  assert.equal(pages.length, 1, 'Expected exactly one owned fixture page');
  const uri = new URL(pages[0].webSocketDebuggerUrl);
  assert.ok(['127.0.0.1', 'localhost'].includes(uri.hostname) && uri.port === String(port));
  const socket = new globalThis.WebSocket(uri);
  await new Promise((done, reject) => {
    const timer = setTimeout(() => { socket.close(); reject(new Error('Viewport connection timed out')); }, 5000);
    socket.addEventListener('open', () => { clearTimeout(timer); done(); }, { once: true });
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Owned Chrome connection failed')); }, { once: true });
  });
  return socket; // Keep our session alive so its viewport override remains applied.
}

async function resize(socket, width, height) {
  await new Promise((done, reject) => {
    const finish = (error) => { clearTimeout(timer); socket.removeEventListener('message', receive); if (error) reject(error); else done(); };
    const timer = setTimeout(() => finish(new Error('Viewport command timed out')), 5000);
    const receive = ({ data }) => {
      const message = JSON.parse(data);
      if (message.id === 1) finish(message.error ? new Error(JSON.stringify(message.error)) : null);
    };
    socket.addEventListener('message', receive);
    socket.send(JSON.stringify({ id: 1,
      method: 'Emulation.setDeviceMetricsOverride', params: { width, height,
        deviceScaleFactor: 1, mobile: false, screenWidth: width, screenHeight: height } }));
  });
}

export async function qualify() {
  const evidence = resolve(process.env.PRELIMINARY_MARIONETTE_EVIDENCE_DIR ?? join(tmpdir(), 'preliminary-marionette'));
  mkdirSync(evidence); // Refuse stale evidence from an earlier attempt.
  const work = mkdtempSync(join(tmpdir(), 'sm-preliminary-marionette-'));
  const uriFile = join(work, 'vm-uri.txt'); // Capability stays outside uploaded evidence.
  const env = { ...process.env, CI: 'true', FLUTTER_SUPPRESS_ANALYTICS: 'true', CHROME_EXECUTABLE: '/opt/google/chrome/chrome' };
  const controller = new AbortController();
  const abort = () => controller.abort(new Error('Qualification interrupted or timed out'));
  const deadline = setTimeout(abort, 8 * 60_000);
  process.once('SIGTERM', abort); process.once('SIGINT', abort);
  let child, viewport, exited = false, processError, pendingLog = '', uri;
  const report = { status: 'failed', scope: 'synthetic_page_and_store', productionPublicationVerified: false };
  const runtimeLog = join(evidence, 'flutter.log');
  const runtimeOutput = (chunk) => {
    pendingLog += chunk.toString();
    let index;
    while ((index = pendingLog.indexOf('\n')) >= 0) {
      appendFileSync(runtimeLog, `${redact(pendingLog.slice(0, index))}\n`);
      pendingLog = pendingLog.slice(index + 1);
    }
  };
  const run = async (program, args) => {
    const result = await execute(program, args, { cwd: root, env, timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024, signal: controller.signal });
    return result.stdout;
  };
  const waitFor = async (operation, milliseconds) => {
    const until = Date.now() + milliseconds;
    let last;
    do {
      controller.signal.throwIfAborted();
      if (exited || processError) throw processError ?? new Error('Flutter exited before qualification completed');
      try { return await operation(); } catch (error) { last = error; }
      await delay(1000, undefined, { signal: controller.signal });
    } while (Date.now() < until);
    throw last ?? new Error('Qualification readiness timed out');
  };
  const cli = async (...args) => run('dart', ['pub', 'global', 'run', 'marionette_cli:marionette', '--uri', uri, '--timeout', '10', ...args]);
  const view = async (name, required, absent = []) => waitFor(async () => {
    const elements = await cli('get-interactive-elements');
    writeFileSync(join(evidence, `${name}-elements.txt`), redact(elements));
    assertTexts(elements, required, absent);
  }, 25_000);
  const screenshot = async (name, width, height) => waitFor(async () => {
    const path = join(evidence, `${name}.png`);
    await cli('take-screenshots', '--output', path);
    assertPng(readFileSync(path), width, height);
  }, 10_000);
  const logs = async () => {
    const output = await cli('get-logs');
    writeFileSync(join(evidence, 'marionette-logs.txt'), redact(output));
    assert.doesNotMatch(output, /Synthetic Flutter error:/);
    return output;
  };
  const stop = async () => {
    if (!child?.pid) return;
    if (!exited && !child.stdin.destroyed) child.stdin.write('q\n');
    for (let attempt = 0; !exited && attempt < 50; attempt += 1) await delay(100);
    const signalGroup = (signal) => {
      try { process.kill(-child.pid, signal); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    };
    signalGroup('SIGTERM');
    for (let attempt = 0; !exited && attempt < 20; attempt += 1) await delay(100);
    signalGroup('SIGKILL');
    for (let attempt = 0; !exited && attempt < 20; attempt += 1) await delay(100);
    assert.ok(exited, 'Owned Flutter process did not stop');
  };
  try {
    report.head = (await run('git', ['rev-parse', 'HEAD'])).trim();
    if (process.env.GITHUB_SHA) assert.equal(report.head, process.env.GITHUB_SHA);
    assert.equal(process.platform, 'linux');
    assert.notEqual(process.getuid(), 0, 'Chrome must run with its normal user sandbox');
    const chromePath = realpathSync(env.CHROME_EXECUTABLE), chrome = statSync(chromePath);
    report.chromeFile = { path: chromePath, uid: chrome.uid, mode: (chrome.mode & 0o7777).toString(8) };
    assert.equal(chromePath, env.CHROME_EXECUTABLE);
    accessSync(chromePath, constants.X_OK);
    // Runner configure-system.sh sets /opt mode 777; verify installed binary content instead.
    // https://github.com/actions/runner-images/blob/ubuntu24/20261129.29/images/ubuntu/scripts/build/configure-system.sh
    // Scope dpkg's MD5 integrity record to the binary: the image intentionally removes Chrome's cron file.
    assertChromePackage(chrome, await run('dpkg-query', ['--admindir=/var/lib/dpkg', '-S', chromePath]),
      await run('dpkg-query', ['--admindir=/var/lib/dpkg', '--control-show', 'google-chrome-stable', 'md5sums']),
      await run('md5sum', [chromePath]));
    report.chrome = (await run(env.CHROME_EXECUTABLE, ['--version'])).trim();
    report.flutter = JSON.parse(await run('flutter', ['--version', '--machine'])).frameworkVersion;
    assert.equal(report.flutter, JSON.parse(readFileSync(join(root, 'apps/frontend/.fvmrc'), 'utf8')).flutter);
    assert.match(await run('dart', ['pub', 'global', 'list']), /^marionette_cli 0\.6\.0$/m);
    report.marionette = '0.6.0';
    await availablePort(53217);
    const chromePort = await availablePort(0);
    child = spawn('flutter', ['run', '--no-pub', '-d', 'chrome', '--web-hostname=127.0.0.1', '--web-port=53217',
      '--no-web-resources-cdn', '--web-browser-flag=--headless=new', '--web-browser-flag=--disable-background-networking',
      `--web-browser-debug-port=${chromePort}`, `--vmservice-out-file=${uriFile}`,
      `--web-define=SOCIAL_MONITOR_RELEASE_ID=${report.head}`,
      `--filesystem-root=${join(root, 'apps/frontend/features/summaries')}`,
      '-t', '../features/summaries/test_driver/preliminary_qualification.dart'],
    { cwd: join(root, 'apps/frontend/app'), env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    child.once('error', (error) => { processError = error; });
    child.once('close', () => { exited = true; });
    child.stdin.on('error', (error) => { if (error.code !== 'EPIPE') processError = error; });
    child.stdout.on('data', runtimeOutput); child.stderr.on('data', runtimeOutput);
    await waitFor(async () => {
      assert.ok(existsSync(uriFile), 'Waiting for the Flutter VM service');
      uri = readFileSync(uriFile, 'utf8').trim();
      const address = new URL(uri);
      assert.ok(address.protocol === 'ws:' && address.hostname === '127.0.0.1');
    }, 180_000);
    await view('initial', readyText);
    await logs();
    viewport = await openViewport(chromePort);
    await resize(viewport, 1200, 900);
    await view('wide', readyText); await screenshot('wide', 1200, 900);
    await resize(viewport, 320, 900);
    await view('narrow', readyText); await screenshot('narrow', 320, 900);
    await cli('tap', '--text', 'example.test · Source 1');
    assert.match(await logs(), /Synthetic source callback: https:\/\/example\.test\/source/);
    await cli('tap', '--text', 'Refresh');
    await view('forbidden', ['Access unavailable', 'Retry'], readyText);
    await screenshot('forbidden', 320, 900);
    await cli('tap', '--key', 'app-button-Retry-secondary-true');
    await view('missing', ['Preliminary summary unavailable', 'Refresh'], readyText);
    await screenshot('missing', 320, 900);
    assertDistinctStates(['narrow', 'forbidden', 'missing'].map((name) => readFileSync(join(evidence, `${name}.png`))));
    await cli('tap', '--text', 'Refresh');
    await view('restored', readyText);
    assertFixtureLogs(await logs());
    report.status = 'passed';
    report.checks = ['wide', 'narrow', 'source_callback', 'forbidden_clears_text', 'missing_clears_text', 'restored'];
  } catch (error) {
    report.error = redact(error.stack ?? error);
    if (uri && !controller.signal.aborted) await logs().catch(() => {});
    process.exitCode = 1;
  } finally {
    clearTimeout(deadline);
    viewport?.close();
    await stop().catch((error) => { report.status = 'failed'; report.cleanupError = redact(error); process.exitCode = 1; });
    if (pendingLog) appendFileSync(runtimeLog, redact(pendingLog));
    writeFileSync(join(evidence, 'result.json'), `${JSON.stringify(report, null, 2)}\n`);
    rmSync(work, { recursive: true, force: true });
    process.removeListener('SIGTERM', abort); process.removeListener('SIGINT', abort);
  }
  console.log(`Synthetic preliminary Marionette qualification: ${report.status}; evidence: ${evidence}`);
  if (report.error) console.error(report.error);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  qualify().catch((error) => { console.error(redact(error.stack ?? error)); process.exitCode = 1; });
}
