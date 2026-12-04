import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { assertChromePackage, assertDistinctStates, assertFixtureLogs, assertPng, assertTexts, redact } from './qualify-preliminary-marionette.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const script = read('./qualify-preliminary-marionette.mjs');
const workflow = read('../.github/workflows/pull-request.yml');
const fixture = read('../apps/frontend/features/summaries/test_driver/preliminary_qualification.dart');

test('runner Chrome mode 777 uses installed package integrity while rejecting a substituted binary', () => {
  const chrome = { uid: 0, mode: 0o100777, isFile: () => true };
  const owner = 'google-chrome-stable: /opt/google/chrome/chrome\n';
  const manifest = `${'a'.repeat(32)}  opt/google/chrome/chrome\n`;
  const actual = `${'a'.repeat(32)}  /opt/google/chrome/chrome\n`;
  assertChromePackage(chrome, owner, manifest, actual);
  assert.throws(() => assertChromePackage({ ...chrome, uid: 1001 }, owner, manifest, actual), /root-owned/);
  assert.throws(() => assertChromePackage({ ...chrome, isFile: () => false }, owner, manifest, actual), /regular/);
  assert.throws(() => assertChromePackage(chrome, owner.replace('google-chrome-stable', 'unreviewed'), manifest, actual));
  assert.throws(() => assertChromePackage(chrome, owner, '', actual), /exactly one/);
  assert.throws(() => assertChromePackage(chrome, owner, manifest + manifest, actual), /exactly one/);
  assert.throws(() => assertChromePackage(chrome, owner, manifest, actual.replace('a'.repeat(32), 'b'.repeat(32))), /differs/);
});

test('capability URLs are redacted, including DevTools links and interrupted log fragments', () => {
  const input = [
    'VM ws://127.0.0.1:45678/synthetic-capability=/ws',
    'Service http://localhost:45678/synthetic-capability=/',
    'DevTools http://127.0.0.1:45679/?uri=ws%3A%2F%2F127.0.0.1%3A45678%2Fsynthetic-capability',
    'IPv6 ws://[::1]:45678/synthetic-capability=/ws',
    'Fragment http://127.0.0.1:45678/synthetic-capability',
    'Canonical http://127.0.0.1:53217/',
    'Source https://example.test/source',
  ].join('\n');
  const redacted = redact(input);
  assert.doesNotMatch(redacted, /synthetic-capability|45678|45679/);
  assert.equal((redacted.match(/\[local-debug-endpoint\]/g) ?? []).length, 5);
  assert.match(redacted, /http:\/\/127\.0\.0\.1:53217\//);
  assert.match(redacted, /https:\/\/example\.test\/source/);
  assert.doesNotMatch(redact('http://127.0.0.1:53217/?uri=synthetic-capability'), /synthetic-capability/);
});

test('missing visible evidence and stale summary text fail qualification', () => {
  const ready = 'Type: Text, Text: "Synthetic review"\nType: Text, Text: "Source 1"';
  assertTexts(ready, ['Synthetic review', 'Source 1']);
  assert.throws(() => assertTexts(ready, ['Incomplete coverage']), /Missing visible/);
  assert.throws(() => assertTexts(ready, [], ['Synthetic review']), /Stale visible/);
  assert.throws(() => assertTexts('Text: "Synthetic review hidden"', ['Synthetic review']), /Missing visible/);
});

test('only the complete ordered state sequence and one source action pass', () => {
  const logs = ['Synthetic read 1: published', 'Synthetic source callback: https://example.test/source',
    'Synthetic read 2: forbidden', 'Synthetic read 3: missing', 'Synthetic read 4: published'].join('\n');
  assertFixtureLogs(logs);
  for (const invalid of [
    logs.replace('Synthetic read 2: forbidden', ''),
    logs.replace('Synthetic read 3: missing', 'Synthetic read 3: published'),
    logs.replace('Synthetic source callback:', 'Source callback absent:'),
    `${logs}\nSynthetic source callback: https://example.test/source`,
    logs.split('\n').reverse().join('\n'),
    `${logs}\nSynthetic read 5: published`,
    `${logs}\nSynthetic Flutter error: overflow`,
  ]) assert.throws(() => assertFixtureLogs(invalid));
});

test('screenshots must be complete PNGs at the observed viewport and distinct across states', () => {
  const png = readFileSync(new URL('../apps/frontend/app/web/icons/Icon-192.png', import.meta.url));
  assertPng(png, 192, 192);
  assert.throws(() => assertPng(png, 320, 900), /width/);
  assert.throws(() => assertPng(png, 192, 900), /height/);
  assert.throws(() => assertPng(png.subarray(0, -1), 192, 192), /Truncated PNG/);
  const corrupt = Buffer.from(png); corrupt[0] = 0;
  assert.throws(() => assertPng(corrupt, 192, 192), /must be PNG/);
  assert.throws(() => assertPng(Buffer.alloc(0), 320, 900), /missing/);
  assert.throws(() => assertDistinctStates([png, png, png]), /identical/);
  assert.throws(() => assertDistinctStates([]), /Require published/);
});

function step(name) {
  const start = workflow.indexOf(`      - name: ${name}\n`);
  assert.ok(start > workflow.indexOf('  frontend:\n'), `Missing frontend step: ${name}`);
  return workflow.slice(start).split(/\n {6}- name: /)[0];
}

test('existing frontend job requires the pinned qualifier and retains only synthetic evidence', () => {
  const qualification = step('Qualify the synthetic preliminary reader with Marionette');
  assert.match(qualification, /timeout-minutes: 10/);
  assert.match(qualification, /CI: 'true'/);
  assert.match(qualification, /FLUTTER_SUPPRESS_ANALYTICS: 'true'/);
  assert.match(qualification, /set -euo pipefail/);
  assert.match(qualification, /dart pub global activate marionette_cli 0\.6\.0\n/);
  assert.match(qualification, /node --test scripts\/qualify-preliminary-marionette\.test\.mjs\n/);
  assert.match(qualification, /node scripts\/qualify-preliminary-marionette\.mjs/);
  assert.doesNotMatch(qualification, /\bif:|continue-on-error|\|\| true/);
  const upload = step('Store synthetic preliminary Marionette evidence');
  assert.match(upload, /if: always\(\)/);
  assert.match(upload, /actions\/upload-artifact@b7c566a772e6b6bfb58ed0dc250532a479d7789f/);
  assert.match(upload, /path: \$\{\{ runner\.temp \}\}\/preliminary-marionette\n/);
  assert.match(upload, /if-no-files-found: error/);
  assert.match(upload, /retention-days: 7/);
  assert.doesNotMatch(upload, /continue-on-error|vm-uri|flutter-runtime\.log/);
});

test('runtime uses one owned canonical fixture, bounded cleanup and no sandbox bypass', () => {
  assert.match(script, /CHROME_EXECUTABLE: '\/opt\/google\/chrome\/chrome'/);
  assert.match(script, /assert\.notEqual\(process\.getuid\(\), 0/);
  assert.match(script, /accessSync\(chromePath, constants\.X_OK\)/);
  assert.match(script, /run\('dpkg-query', \['--admindir=\/var\/lib\/dpkg', '-S', chromePath\]\)/);
  assert.match(script, /run\('dpkg-query', \['--admindir=\/var\/lib\/dpkg', '--control-show', 'google-chrome-stable', 'md5sums'\]\)/);
  assert.match(script, /run\('md5sum', \[chromePath\]\)/);
  assert.match(script, /--web-hostname=127\.0\.0\.1.*--web-port=53217/);
  assert.match(script, /await availablePort\(53217\)/);
  assert.match(script, /--headless=new/);
  assert.doesNotMatch(script, /--no-sandbox|--disable-setuid-sandbox|--web-run-headless/);
  assert.deepEqual([...script.matchAll(/method: '([^']+)'/g)].map((match) => match[1]),
    ['Emulation.setDeviceMetricsOverride']);
  assert.match(script, /setTimeout\(abort, 8 \* 60_000\)/);
  assert.match(script, /timeout: 30_000/);
  assert.match(script, /}, 180_000\)/);
  assert.match(script, /detached: true/);
  assert.match(script, /child\.stdin\.write\('q\\n'\)/);
  assert.match(script, /process\.kill\(-child\.pid, signal\)/);
  assert.deepEqual([...script.matchAll(/attempt < (\d+)/g)].map((match) => Number(match[1])), [50, 20, 20]);
  assert.match(script, /signalGroup\('SIGTERM'\)/);
  assert.match(script, /signalGroup\('SIGKILL'\)/);
  assert.match(script, /assert\.ok\(exited, 'Owned Flutter process did not stop'\)/);
  assert.match(script, /const uriFile = join\(work, 'vm-uri\.txt'\)/);
  assert.match(script, /appendFileSync\(runtimeLog,.*redact\(/);
  assert.match(script, /rmSync\(work, \{ recursive: true, force: true \}\)/);
  assert.match(fixture, /PublishedPreliminarySummaryPage\(/);
  assert.match(fixture, /Synthetic Flutter error:/);
  assert.doesNotMatch(fixture, /GeneratedApi|HttpClient|main_connected|main_marionette/);
});
