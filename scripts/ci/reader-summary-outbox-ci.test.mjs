import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
const require=createRequire(import.meta.url);
const yaml=require('js-yaml');
const source=readFileSync('.github/workflows/pull-request.yml','utf8');
const workflow=yaml.load(source,{schema:yaml.CORE_SCHEMA});
const runner=readFileSync('scripts/check-reader-summary-outbox-integration.mjs','utf8');
const pkg=JSON.parse(readFileSync('package.json','utf8'));
const images=[
 'postgres@sha256:d74eeac9a635390a49bc21bd49fccd973de707e2a53a76ac49b552b8712ec46f',
 'rabbitmq@sha256:c601bbed8c3138c74d13439d1db867c106ec76029c3c9e458c11e18c3de25b2e',
 'node@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530',
];
function inspect(w){
 const job=w.jobs?.static_quality;assert.ok(job);assert.equal(job.if,undefined);assert.equal(job['runs-on'],'ubuntu-24.04');
 const steps=job.steps;const proof=steps.find(s=>typeof s.run==='string'&&s.run.includes('node --test scripts/ci/check-release-gate-ci.test.mjs'));assert.ok(proof);assert.equal(proof.if,undefined);assert.ok(proof.run.includes('node --test scripts/ci/reader-summary-outbox-ci.test.mjs'));const install=steps.findIndex(s=>s.run==='npm ci');const generate=steps.findIndex(s=>s.run==='npm run prisma:generate');
 const gate=steps.findIndex(s=>s.name==='Verify isolated reader-summary outbox delivery');assert.ok(install>=0&&generate>install&&gate>generate);
 const step=steps[gate];assert.equal(step.if,undefined);assert.notEqual(step['continue-on-error'],true);assert.match(step.run,/^\s*set -euo pipefail/mu);assert.match(step.run,/^\s*npm run check:reader-summary-outbox-integration\s*$/mu);
 for(const image of images){assert.ok(step.run.includes(`docker pull ${image}`));assert.ok(runner.includes(image));}
}
test('mandatory CI gate uses provisioned, pinned isolated fixtures',()=>{inspect(workflow);assert.equal(pkg.scripts['check:reader-summary-outbox-integration'],'node scripts/check-reader-summary-outbox-integration.mjs');assert.ok(!pkg.scripts.verify.includes('npm run check:reader-summary-outbox-integration'));assert.ok(workflow.jobs.static_quality.steps.some(s=>typeof s.run==='string'&&s.run.includes('node --test scripts/ci/reader-summary-outbox-ci.test.mjs')));assert.ok(runner.includes("'--network','none'"));assert.ok(runner.includes("'--internal'"));assert.ok(runner.includes("'--pull=never'"));assert.ok(runner.includes("process.platform!=='linux'"));assert.ok(runner.includes("/usr/local/bin/node"));assert.ok(!runner.includes('process.execPath'));assert.ok(readFileSync('jest.reader-summary-integration.config.mjs','utf8').includes('integration'));});
test('CI gate contract fails if skipped, unpinned, or generation omitted',()=>{
 for(const mutate of [w=>{w.jobs.static_quality.steps=w.jobs.static_quality.steps.filter(s=>s.name!=='Verify isolated reader-summary outbox delivery')},w=>{w.jobs.static_quality.steps.find(s=>s.name==='Verify isolated reader-summary outbox delivery').if=false},w=>{w.jobs.static_quality.steps.find(s=>s.name==='Verify isolated reader-summary outbox delivery').run='npm run check:reader-summary-outbox-integration'},w=>{w.jobs.static_quality.steps=w.jobs.static_quality.steps.filter(s=>s.run!=='npm run prisma:generate')},w=>{const p=w.jobs.static_quality.steps.find(s=>typeof s.run==='string'&&s.run.includes('node --test scripts/ci/check-release-gate-ci.test.mjs'));p.run=p.run.replace('node --test scripts/ci/reader-summary-outbox-ci.test.mjs','')}]){const changed=JSON.parse(JSON.stringify(workflow));mutate(changed);assert.throws(()=>inspect(changed));}
});

test('reliability and legacy-writer regressions stay in the mandatory isolated gate', () => {
  for (const suite of ['reader-summary-request-reliability', 'scan-attempt-compatibility']) {
    assert.ok(runner.includes("'" + suite + "'"));
    assert.ok(readFileSync('scripts/lib/' + suite + '.integration.ts', 'utf8').includes('test('));
  }
});
