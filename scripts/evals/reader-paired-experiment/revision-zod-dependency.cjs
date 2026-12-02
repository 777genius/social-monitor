'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createHash } = require('node:crypto');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const manifestSha256 = '7418375295812d5cebca7b60439727e97314586052b35af40a2ec9804b7c1eb3';
const integrities = new Map([
  ['4.4.3', 'sha512-ytENFjIJFl2UwYglde2jchW2Hwm4GJFLDiSXWdTrJQBIN9Fcyp7n4DhxJEiWNAJMV1/BqWfW/kkg71UDcHJyTQ=='],
  ['4.6.7', 'sha512-g8W2D2kU6a8untc053fX1uVBKzM7yqAxW/3zwk83+6RyF2+SKOuV+c0wBDhUwzV1PaGapmZH+rmcUzPf+3CGwg=='],
]);
// These are the two literal response schemas in immutable FINAL, serialized in
// declaration order. This is a bounded interpreter substitution, not proof of
// general Zod equivalence or execution of historical 4.4.3 package bytes.
const schemaHashes = Object.freeze([
  '9bcb729d2a08a7f202aec9d587554cf7a549dea44e20e9bbf48d146e1944121d',
  '91107423c2c3c60661779623354baaa98ad003f3c23deaf3624efe7b8fae742a',
]);
const capability = (name, implementation) => new Proxy(Object.freeze({ [name]: implementation }), {
  get(target, key) {
    if (key === name) return target[key];
    throw Error(`zod_capability_forbidden:${String(key)}`);
  },
});

function boundedZod(lockBytes, closure) {
  const historical = JSON.parse(lockBytes).packages?.['node_modules/zod'];
  const historicalLockSha256 = hash(lockBytes);
  const packageFile = require.resolve('zod/package.json'), root = path.dirname(packageFile);
  const packageBytes = fs.readFileSync(packageFile), metadata = JSON.parse(packageBytes);
  if (!integrities.has(historical?.version) || metadata.version !== '4.6.7') {
    throw Error('parser_dependency_version_mismatch:zod');
  }
  if (historical.integrity !== integrities.get(historical.version) ||
      historical.resolved !== `https://registry.npmjs.org/zod/-/zod-${historical.version}.tgz`) {
    throw Error('parser_dependency_lock_mismatch:zod');
  }
  const manifestBytes = fs.readFileSync(path.join(__dirname, 'revision-zod-4.6.7.json'));
  if (hash(manifestBytes) !== manifestSha256) throw Error('parser_dependency_digest_mismatch:zod');
  const manifest = JSON.parse(manifestBytes), verified = new Map();
  // Snapshot and verify every admitted byte before evaluating any package code.
  // Execution below reads this snapshot, never the filesystem or require.cache.
  for (const [file, digest] of Object.entries(manifest.files)) {
    const bytes = file === 'package.json' ? packageBytes : fs.readFileSync(path.join(root, file));
    if (hash(bytes) !== digest) throw Error('parser_dependency_digest_mismatch:zod');
    verified.set(file, bytes);
  }
  if (require.resolve('zod') !== path.join(root, 'index.cjs')) throw Error('zod_entrypoint_forbidden');
  closure['zod/package.json'] = hash(packageBytes);
  const context = vm.createContext({}, { codeGeneration: { strings: false, wasm: false } });
  const modules = new Map(), usedSchemas = new Set();
  const run = (text, filename) => new vm.Script(text, { filename }).runInContext(context, { timeout: 1000 });
  function load(file) {
    if (!file.endsWith('.cjs') || !verified.has(file)) throw Error('zod_module_forbidden');
    if (modules.has(file)) return modules.get(file).exports;
    const module = { exports: {} }; modules.set(file, module);
    closure[`zod/${file}`] = hash(verified.get(file));
    context.__module = module;
    context.__require = specifier => {
      if (typeof specifier !== 'string' || !/^\.\.?\//.test(specifier)) throw Error('zod_external_dependency_forbidden');
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
      if (target.startsWith('../') || path.posix.isAbsolute(target)) throw Error('zod_external_dependency_forbidden');
      return load(target);
    };
    run(`(function(require,module,exports){${verified.get(file).toString()}\n})(__require,__module,__module.exports)`, `zod-4.6.7/${file}`);
    return module.exports;
  }
  const zod = load('index.cjs');
  delete context.__module; delete context.__require;
  function recordIdentity() {
    closure['zod/bounded-schema-interpreter.v1'] = Object.freeze({
      mode: historical.version === '4.6.7' ? 'exact-secure-schema' : 'bounded-secure-schema',
      historical: Object.freeze({ version: historical.version, resolved: historical.resolved, integrity: historical.integrity }),
      historicalLockSha256, installedVersion: '4.6.7', manifestSha256,
      installedArtifact: Object.freeze({ ...manifest.artifact }),
      admittedSchemaSha256: schemaHashes,
      usedSchemaSha256: Object.freeze([...usedSchemas].sort()),
    });
  }
  recordIdentity();
  return capability('fromJSONSchema', (schema, ...options) => {
    if (options.length) throw Error('zod_schema_options_forbidden');
    let serialized;
    try { serialized = JSON.stringify(schema); } catch { throw Error('zod_schema_contract_forbidden'); }
    const schemaSha256 = typeof serialized === 'string' ? hash(serialized) : undefined;
    if (!schemaHashes.includes(schemaSha256)) throw Error('zod_schema_contract_forbidden');
    context.__zod = zod; context.__schemaBytes = serialized;
    let validator;
    try { validator = run('__zod.fromJSONSchema(JSON.parse(__schemaBytes))', 'zod-bounded-schema.cjs'); }
    finally { delete context.__zod; delete context.__schemaBytes; }
    usedSchemas.add(schemaSha256); recordIdentity();
    return capability('safeParse', (raw, ...parseOptions) => {
      if (parseOptions.length) throw Error('zod_parse_options_forbidden');
      context.__validator = validator; context.__raw = raw;
      let result;
      try { result = run('__validator.safeParse(__raw)', 'zod-bounded-parse.cjs'); }
      finally { delete context.__validator; delete context.__raw; }
      if (result.success) return Object.freeze({ success: true });
      // FINAL reads only these diagnostics and retains its own original raw
      // value. Do not expose parsed copies, error messages or other Zod APIs.
      const issues = Array.from(result.error.issues, issue => Object.freeze({
        path: Object.freeze(Array.from(issue.path)), code: issue.code,
        ...(issue.code === 'unrecognized_keys' ? { keys: Object.freeze(Array.from(issue.keys)) } : {}),
      }));
      return Object.freeze({ success: false, error: Object.freeze({ issues: Object.freeze(issues) }) });
    });
  });
}
module.exports = { boundedZod };
