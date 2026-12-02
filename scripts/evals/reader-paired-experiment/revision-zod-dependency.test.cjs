'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { parserDependencies } = require('./revision-parser-dependencies.cjs');
const { OLD, FINAL, revisionSource, sha } = require('./revision-source.cjs');
const { replayHost } = require('./replay-host.cjs');

const identityKey = 'zod/bounded-schema-interpreter.v1';
const packageFile = require.resolve('zod/package.json');
const packageRoot = path.dirname(packageFile);
const entryFile = require.resolve('zod');
const manifestFile = path.join(__dirname, 'revision-zod-4.6.7.json');
const lockAt = revision => execFileSync('git', ['show', `${revision}:package-lock.json`]);
const historicalBytes = lockAt(FINAL);
const currentBytes = fs.readFileSync(path.join(process.cwd(), 'package-lock.json'));
const clone = value => JSON.parse(JSON.stringify(value));
const load = bytes => parserDependencies(bytes).load('zod');
const schemaFile = 'libs/summary/adapters/model/agent-runtime-reader-summary-story-relation-verifier-prompt.ts';
const parserFile = 'libs/summary/adapters/model/story-relation-response-schema.ts';
const clock = '2026-09-09T03:34:50.293Z';
const historicalSchemas = revisionSource(process.cwd(), FINAL, clock).load(schemaFile);
// Independently anchored to the immutable FINAL declarations, not the adapter's
// schema allowlist. The truth table below is explicit rather than schema-driven.
const schemas = [
  { kind: 'story', name: 'agentRuntimeReaderSummaryStoryRelationVerifierJsonSchema',
    sha256: '9bcb729d2a08a7f202aec9d587554cf7a549dea44e20e9bbf48d146e1944121d' },
  { kind: 'related', name: 'agentRuntimeReaderSummaryRelatedTopicVerifierJsonSchema',
    sha256: '91107423c2c3c60661779623354baaa98ad003f3c23deaf3624efe7b8fae742a' },
].map(spec => ({ ...spec, schema: clone(historicalSchemas[spec.name]) }));
const schemaHashes = schemas.map(spec => spec.sha256).sort();

function decision(kind, changes = {}) {
  return {
    leftFeedItemId: 'synthetic-left', rightFeedItemId: 'synthetic-right',
    ...(kind === 'story' ? { sameStory: true } : { relation: 'same_story' }),
    confidenceScore: 0.5, rationale: 'synthetic rationale', ...changes,
  };
}

function cases(kind) {
  const row = changes => ({ decisions: [decision(kind, changes)] });
  const relationKey = kind === 'story' ? 'sameStory' : 'relation';
  return [
    ['empty decisions', { decisions: [] }, true],
    ['one valid decision', row(), true],
    ['several valid decisions', { decisions: [decision(kind), decision(kind)] }, true],
    ['lower inclusive confidence', row({ confidenceScore: 0 }), true],
    ['upper inclusive confidence', row({ confidenceScore: 1 }), true],
    ['strings have no invented minimum length', row({ leftFeedItemId: '', rightFeedItemId: '', rationale: '' }), true],
    ...(kind === 'story' ? [['negative decision', row({ sameStory: false }), true]] : [
      ['related topic decision', row({ relation: 'related_topic' }), true],
      ['unrelated decision', row({ relation: 'unrelated' }), true],
    ]),
    ['null envelope', null, false],
    ['array envelope', [], false],
    ['string envelope', 'synthetic wrong type', false],
    ['missing decisions', {}, false],
    ['null decisions', { decisions: null }, false],
    ['object decisions', { decisions: {} }, false],
    ['null decision', { decisions: [null] }, false],
    ['unknown envelope property', { ...row(), extra: true }, false],
    ['unknown decision property', row({ extra: true }), false],
    ['numeric left identifier', row({ leftFeedItemId: 3 }), false],
    ['numeric right identifier', row({ rightFeedItemId: 3 }), false],
    ['numeric rationale', row({ rationale: 3 }), false],
    ['string confidence', row({ confidenceScore: '0.5' }), false],
    ['below lower confidence', row({ confidenceScore: -0.01 }), false],
    ['above upper confidence', row({ confidenceScore: 1.01 }), false],
    ['nonfinite confidence', row({ confidenceScore: Infinity }), false],
    ['NaN confidence', row({ confidenceScore: NaN }), false],
    ['invalid relation value', row({ [relationKey]: 'synthetic-invalid' }), false],
    ...['leftFeedItemId', 'rightFeedItemId', relationKey, 'confidenceScore', 'rationale'].map(key => {
      const value = row(); delete value.decisions[0][key];
      return [`missing ${key}`, value, false];
    }),
  ];
}

test('historical schema hashes are derived from the immutable FINAL source', () => {
  for (const spec of schemas) assert.equal(sha(JSON.stringify(spec.schema)), spec.sha256);
});

test('historical locks retain their bytes and report the bounded secure interpreter separately', () => {
  for (const revision of [OLD, FINAL]) {
    const bytes = lockAt(revision), original = Buffer.from(bytes);
    const dependencies = parserDependencies(bytes), zod = dependencies.load('zod');
    const pin = JSON.parse(bytes).packages['node_modules/zod'];
    assert.equal(pin.version, '4.4.3');
    assert.deepEqual(dependencies.closure[identityKey].usedSchemaSha256, []);
    for (const spec of schemas) zod.fromJSONSchema(spec.schema);
    zod.fromJSONSchema(schemas[0].schema);
    const evidence = clone(dependencies.closure[identityKey]);
    assert.equal(evidence.mode, 'bounded-secure-schema');
    assert.deepEqual(evidence.historical, { version: pin.version, resolved: pin.resolved, integrity: pin.integrity });
    assert.equal(evidence.historicalLockSha256, sha(bytes));
    assert.equal(evidence.installedVersion, '4.6.7');
    assert.equal(evidence.manifestSha256, sha(fs.readFileSync(manifestFile)));
    assert.deepEqual([...evidence.admittedSchemaSha256].sort(), schemaHashes);
    assert.deepEqual(evidence.usedSchemaSha256, schemaHashes);
    const repeated = parserDependencies(bytes), repeatedZod = repeated.load('zod');
    for (const spec of [...schemas].reverse()) repeatedZod.fromJSONSchema(spec.schema);
    assert.deepEqual(repeated.closure, dependencies.closure);
    assert.deepEqual(bytes, original);
  }
});

test('current exact lock has a distinct identity while recording every executed package file', () => {
  const dependencies = parserDependencies(currentBytes), zod = dependencies.load('zod');
  for (const spec of schemas) zod.fromJSONSchema(spec.schema);
  const evidence = dependencies.closure[identityKey];
  assert.equal(evidence.mode, 'exact-secure-schema');
  assert.equal(evidence.historical.version, '4.6.7');
  assert.equal(evidence.historicalLockSha256, sha(currentBytes));
  const historical = parserDependencies(historicalBytes); historical.load('zod');
  assert.notDeepEqual(evidence, historical.closure[identityKey]);
  const manifest = JSON.parse(fs.readFileSync(manifestFile));
  assert.equal(manifest.version, '4.6.7');
  assert.equal(manifest.artifact.resolved, 'https://registry.npmjs.org/zod/-/zod-4.6.7.tgz');
  assert.equal(manifest.artifact.integrity, JSON.parse(currentBytes).packages['node_modules/zod'].integrity);
  assert.equal(manifest.artifact.sha256, '84efd155bed93270286e793fc951be270b536cbd5b0eeb111f0fa3967201d698');
  const files = Object.entries(dependencies.closure).filter(([key]) => key !== identityKey);
  assert.ok(files.length > 2);
  assert.equal(dependencies.closure['zod/package.json'], sha(fs.readFileSync(packageFile)));
  for (const [key, digest] of files) {
    assert.ok(key.startsWith('zod/'));
    const relative = key.slice(4);
    assert.equal(digest, manifest.files[relative], key);
    assert.equal(digest, sha(fs.readFileSync(path.join(packageRoot, relative))), key);
  }
});

test('caller mutation of lock bytes cannot relabel an already admitted interpreter', () => {
  const bytes = Buffer.from(historicalBytes), originalHash = sha(bytes);
  const dependencies = parserDependencies(bytes), zod = dependencies.load('zod');
  const admitted = clone(dependencies.closure[identityKey]);
  bytes.fill(0);
  assert.notEqual(sha(bytes), originalHash);
  zod.fromJSONSchema(schemas[0].schema);
  const evidence = dependencies.closure[identityKey];
  assert.equal(evidence.historicalLockSha256, originalHash);
  assert.deepEqual(evidence.historical, admitted.historical);
  assert.equal(evidence.mode, 'bounded-secure-schema');
  assert.deepEqual(evidence.usedSchemaSha256, [schemas[0].sha256]);
});

test('missing or unsupported historical versions and altered lock artifacts fail closed', () => {
  for (const bytes of [historicalBytes, currentBytes]) {
    for (const version of ['4.4.2', '4.4.4', '4.6.8', '5.0.0', undefined]) {
      const lock = JSON.parse(bytes); lock.packages['node_modules/zod'].version = version;
      assert.throws(() => load(JSON.stringify(lock)), /parser_dependency_version_mismatch:zod/);
    }
    const missing = JSON.parse(bytes); delete missing.packages['node_modules/zod'];
    assert.throws(() => load(JSON.stringify(missing)), /parser_dependency_version_mismatch:zod/);
    for (const field of ['resolved', 'integrity']) {
      const lock = JSON.parse(bytes); lock.packages['node_modules/zod'][field] += '-synthetic-change';
      assert.throws(() => load(JSON.stringify(lock)), /parser_dependency_lock_mismatch:zod/);
    }
  }
});

test('only the two approved schemas are admitted for historical and exact locks', () => {
  const alterations = [
    schema => { schema.additionalProperties = true; },
    schema => { schema.properties.decisions.items.additionalProperties = true; },
    schema => { schema.properties.decisions.items.required.pop(); },
    schema => { schema.properties.decisions.items.properties.confidenceScore.maximum = 2; },
    schema => { schema.properties.decisions.items.properties.confidenceScore.minimum = -1; },
  ];
  for (const bytes of [historicalBytes, currentBytes]) {
    const zod = load(bytes);
    for (const spec of schemas) for (const alter of alterations) {
      const schema = clone(spec.schema); alter(schema);
      assert.throws(() => zod.fromJSONSchema(schema), /schema/i);
    }
    const related = clone(schemas[1].schema);
    related.properties.decisions.items.properties.relation.enum.push('other');
    assert.throws(() => zod.fromJSONSchema(related), /schema/i);
    assert.throws(() => zod.fromJSONSchema({ type: 'object', properties: { count: { type: 'integer' } } }), /schema/i);
  }
});

for (const spec of schemas) {
  test(`${spec.kind} schema follows the independent valid/invalid truth table without changing input`, () => {
    for (const bytes of [historicalBytes, currentBytes]) {
      const validate = load(bytes).fromJSONSchema(spec.schema);
      for (const [label, raw, expected] of cases(spec.kind)) {
        const before = structuredClone(raw);
        const result = validate.safeParse(raw);
        assert.equal(result.success, expected, label);
        assert.equal(Object.hasOwn(result, 'data'), false, 'parsed copies are not part of the capability');
        assert.deepEqual(raw, before, label);
        if (!expected) {
          assert.ok(result.error.issues.length > 0, label);
          for (const issue of result.error.issues) {
            assert.ok(Object.keys(issue).every(key => ['path', 'code', 'keys'].includes(key)), label);
          }
        }
      }
    }
  });
}

test('representative failures preserve exact issue codes, paths and unknown property names', () => {
  const examples = [
    [{ decisions: [decision('story', { sameStory: 'synthetic wrong type' })] },
      { path: ['decisions', 0, 'sameStory'], code: 'invalid_type' }],
    [{ decisions: [decision('story', { confidenceScore: 1.01 })] },
      { path: ['decisions', 0, 'confidenceScore'], code: 'too_big' }],
    [{ decisions: [decision('story', { confidenceScore: -0.01 })] },
      { path: ['decisions', 0, 'confidenceScore'], code: 'too_small' }],
    [{ decisions: [decision('story', { extra: true })] },
      { path: ['decisions', 0], code: 'unrecognized_keys', keys: ['extra'] }],
    [{ decisions: [decision('story')], extra: true },
      { path: [], code: 'unrecognized_keys', keys: ['extra'] }],
  ];
  for (const bytes of [historicalBytes, currentBytes]) {
    const validator = load(bytes).fromJSONSchema(schemas[0].schema);
    for (const [raw, issue] of examples) {
      const result = validator.safeParse(raw);
      assert.equal(result.success, false);
      assert.deepEqual(result.error.issues, [issue]);
    }
  }
});

test('schema capabilities are frozen and caller mutation cannot change an admitted validator', () => {
  const zod = load(historicalBytes), input = clone(schemas[0].schema);
  const validator = zod.fromJSONSchema(input);
  assert.deepEqual(Object.keys(zod), ['fromJSONSchema']);
  assert.deepEqual(Object.keys(validator), ['safeParse']);
  assert.ok(Object.isFrozen(zod));
  assert.ok(Object.isFrozen(validator));
  for (const key of ['parse', 'object', 'default', 'constructor']) {
    assert.throws(() => zod[key], /zod_capability_forbidden/);
  }
  for (const key of ['parse', 'transform', 'refine', 'constructor']) {
    assert.throws(() => validator[key], /zod_capability_forbidden/);
  }
  assert.throws(() => zod.fromJSONSchema(input, {}), /zod_schema_options_forbidden/);
  assert.throws(() => validator.safeParse({ decisions: [] }, {}), /zod_parse_options_forbidden/);
  assert.throws(() => { validator.safeParse = () => ({ success: true }); }, TypeError);
  input.properties.decisions.items.properties.confidenceScore.maximum = 9;
  input.properties.decisions.items.required = [];
  assert.equal(validator.safeParse({ decisions: [decision('story', { confidenceScore: 2 })] }).success, false);
  assert.equal(validator.safeParse({ decisions: [{}] }).success, false);
  assert.equal(validator.safeParse({ decisions: [decision('story')] }).success, true);
});

test('schema admission executes the verified snapshot rather than a changing property value', () => {
  const input = clone(schemas[0].schema);
  const confidence = input.properties.decisions.items.properties.confidenceScore;
  let reads = 0;
  Object.defineProperty(confidence, 'maximum', { enumerable: true, get: () => ++reads === 1 ? 1 : 9 });
  let validator;
  try { validator = load(historicalBytes).fromJSONSchema(input); }
  catch (error) { assert.match(error.message, /schema/i); return; }
  assert.equal(validator.safeParse({ decisions: [decision('story', { confidenceScore: 2 })] }).success, false);
});

function replaceRead(t, filename, change) {
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => String(file) === filename
    ? change(read(file, ...args)) : read(file, ...args));
}

test('old, future and falsely matching installed package versions are refused', t => {
  for (const version of ['4.4.3', '4.6.6', '4.6.8', '5.0.0']) {
    replaceRead(t, packageFile, bytes => Buffer.from(JSON.stringify({ ...JSON.parse(bytes), version })));
    for (const lock of [historicalBytes, currentBytes]) {
      assert.throws(() => load(lock), /parser_dependency_(version|digest)_mismatch:zod/);
    }
    t.mock.restoreAll();
  }
});

test('changed manifest, package metadata and interpreter bytes are rejected before execution', t => {
  const manifest = JSON.parse(fs.readFileSync(manifestFile));
  const interpreter = Object.keys(manifest.files).find(file => file.endsWith('/from-json-schema.cjs'));
  assert.ok(interpreter);
  for (const filename of [manifestFile, packageFile, entryFile, path.join(packageRoot, interpreter)]) {
    const suffix = filename.endsWith('.json') ? '\n' : '\nthrow Error("changed dependency bytes executed");';
    replaceRead(t, filename, bytes => Buffer.concat([Buffer.from(bytes), Buffer.from(suffix)]));
    for (const lock of [historicalBytes, currentBytes]) {
      assert.throws(() => load(lock), /parser_dependency_digest_mismatch:zod/);
    }
    t.mock.restoreAll();
  }
});

test('poisoned Node entrypoint or interpreter cache cannot replace the verified implementation', () => {
  const manifest = JSON.parse(fs.readFileSync(manifestFile));
  const interpreter = Object.keys(manifest.files).find(file => file.endsWith('/from-json-schema.cjs'));
  assert.ok(interpreter);
  for (const filename of [entryFile, path.join(packageRoot, interpreter)]) {
    const original = require.cache[filename];
    let invoked = false;
    require.cache[filename] = { id: filename, filename, loaded: true, children: [], exports: {
      fromJSONSchema: () => { invoked = true; return { safeParse: () => ({ success: true }) }; },
    } };
    try {
      const validator = load(historicalBytes).fromJSONSchema(schemas[0].schema);
      assert.equal(validator.safeParse({ decisions: [decision('story')] }).success, true);
      assert.equal(validator.safeParse({ decisions: [decision('story', { confidenceScore: 2 })] }).success, false);
      assert.equal(invoked, false);
    } finally {
      if (original) require.cache[filename] = original;
      else delete require.cache[filename];
    }
  }
});

test('the actual FINAL parser retains truth-table acceptance, raw outputs and explicit source identity', () => {
  const host = replayHost();
  try {
    const source = revisionSource(process.cwd(), FINAL, clock, host);
    const parse = source.load(parserFile).assertStoryRelationResponseSchema;
    const prompt = source.load(schemaFile);
    for (const spec of schemas) for (const [label, raw, expected] of cases(spec.kind)) {
      const before = structuredClone(raw);
      const invoke = () => source.invoke(parse, [raw, prompt[spec.name]]);
      if (expected) assert.doesNotThrow(invoke, `${spec.kind}: ${label}`);
      else assert.throws(invoke, error => error.failure?.kind === 'invalid_schema' && error.failure.retryable === false, label);
      assert.deepEqual(raw, before, label);
    }
    const identity = source.identity();
    assert.equal(identity.lockSha256, sha(historicalBytes));
    assert.equal(identity.parserDependencies[identityKey].mode, 'bounded-secure-schema');
    assert.deepEqual([...identity.parserDependencies[identityKey].usedSchemaSha256], schemaHashes);
  } finally { host.close(); }
});

test('the historical parser keeps bounded diagnostics and never includes invalid raw values', () => {
  const host = replayHost(), marker = 'synthetic invalid value must not appear in diagnostics';
  try {
    const source = revisionSource(process.cwd(), FINAL, clock, host);
    const parse = source.load(parserFile).assertStoryRelationResponseSchema;
    const prompt = source.load(schemaFile);
    const raw = { decisions: Array.from({ length: 25 }, () => decision('story', { sameStory: marker })) };
    assert.throws(() => source.invoke(parse, [raw, prompt[schemas[0].name]]), error => {
      assert.equal(error.failure?.kind, 'invalid_schema');
      assert.equal(error.failure.retryable, false);
      assert.ok(!error.message.includes(marker));
      assert.match(error.message, /; 25 errors \(5 omitted\)$/);
      return true;
    });
  } finally { host.close(); }
});

test('the actual FINAL parser rejects own reserved keys at both wire object boundaries', () => {
  const host = replayHost();
  try {
    const source = revisionSource(process.cwd(), FINAL, clock, host);
    const parse = source.load(parserFile).assertStoryRelationResponseSchema;
    const prompt = source.load(schemaFile);
    for (const spec of schemas) for (const boundary of ['envelope', 'decision']) {
      const raw = { decisions: [decision(spec.kind)] };
      const target = boundary === 'envelope' ? raw : raw.decisions[0];
      // An inert scalar-valued own property, not a prototype-changing operation.
      Object.defineProperty(target, '__proto__', { value: 'synthetic extra property', enumerable: true });
      const before = JSON.stringify(raw), prototype = Object.getPrototypeOf(target);
      assert.equal(Object.hasOwn(target, '__proto__'), true);
      assert.throws(() => source.invoke(parse, [raw, prompt[spec.name]]), error => {
        assert.equal(error.failure?.kind, 'invalid_schema');
        assert.match(error.message, /"keyword":"unrecognized_keys"/);
        assert.match(error.message, /"properties":\["__proto__"\]/);
        assert.ok(!error.message.includes('synthetic extra property'));
        return true;
      });
      assert.equal(JSON.stringify(raw), before);
      assert.equal(Object.getPrototypeOf(target), prototype);
    }
  } finally { host.close(); }
});
