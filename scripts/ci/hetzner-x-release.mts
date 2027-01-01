import { createReadStream } from 'node:fs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as A from './hetzner-release-authority.mts';
import { boundedBytes, canonical, checksum, download } from './hetzner-release-observe.mts';
import { HOST_DENIAL_CODES } from './hetzner-release-host-denials.mts';
import { command, runnerConfig, sshTransport } from './hetzner-release-client.mjs';
import type { Transport } from './hetzner-release-client.mjs';

export interface XRequest { sha: string; run: string; action: 'activate' | 'verify' | 'rollback' | 'session-refresh' | 'recover'; username: string }
export function request(event: unknown, env: NodeJS.ProcessEnv): XRequest {
  A.requireValue(['manual', 'auto'].includes(env.HETZNER_RELEASE_MODE ?? '')
    && env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.GITHUB_ACTOR === '777genius'
    && env.GITHUB_REPOSITORY === A.REPOSITORY && env.GITHUB_REF === 'refs/heads/main', 'x-manual-owner');
  const envelope = A.object(event);
  A.requireValue(A.object(envelope.repository).full_name === A.REPOSITORY, 'x-repository');
  const inputs = A.object(envelope.inputs);
  const keys = ['source_sha', 'ci_run_id', 'action'];
  const value = A.exact(inputs, Object.hasOwn(inputs, 'username') ? [...keys, 'username'] : keys);
  A.requireValue(Object.values(value).every(item => typeof item === 'string' && !/\s/u.test(item)), 'x-input-whitespace');
  const sha = A.text(value.source_sha, A.SHA, 'x-sha'), run = A.text(value.ci_run_id, A.RUN, 'x-run');
  A.requireValue(value.action === 'activate' || value.action === 'verify' || value.action === 'rollback'
    || value.action === 'session-refresh' || value.action === 'recover', 'x-action');
  const username = A.text(Object.hasOwn(value, 'username') ? value.username : '',
    value.action === 'session-refresh' ? /^[A-Za-z0-9_]{1,15}$/u : /^$/u, 'x-username');
  return { sha, run, action: value.action, username };
}

export async function xArtifact(get: A.Get, base: A.Authority): Promise<{ id: string; bytes: number; digest: string }> {
  const repo = A.object(await get(''));
  const name = `x-collector-image-${base.run}-${base.attempt}`;
  const all: Record<string, unknown>[] = [], ids = new Set<string>(); let count: number | undefined;
  for (let page = 1; page <= 100; page++) {
    const value = A.exact(await get(`actions/runs/${base.run}/artifacts?per_page=100&page=${page}`), ['total_count', 'artifacts']);
    A.requireValue(typeof value.total_count === 'number' && Number.isInteger(value.total_count)
      && value.total_count > 0 && value.total_count <= 10000 && Array.isArray(value.artifacts)
      && value.artifacts.length <= 100 && (count === undefined || count === value.total_count), 'x-artifact-count');
    count = value.total_count;
    for (const row of value.artifacts) {
      const item = A.object(row), id = A.id(item.id);
      A.requireValue(!ids.has(id), 'x-artifact-duplicate'); ids.add(id); all.push(item);
    }
    A.requireValue(all.length <= count, 'x-artifact-count');
    if (all.length === count) break;
    A.requireValue(value.artifacts.length === 100, 'x-artifact-incomplete');
  }
  A.requireValue(all.length === count, 'x-artifact-incomplete');
  const matches = all.filter(item => item.name === name);
  A.requireValue(matches.length === 1 && matches[0], 'x-artifact-identity');
  const item = matches[0], producer = A.object(item.workflow_run);
  A.requireValue(A.id(producer.id) === base.run && producer.head_sha === base.sha
    && producer.head_branch === 'main' && A.id(producer.repository_id) === A.id(repo.id)
    && A.id(producer.head_repository_id) === A.id(repo.id) && item.expired === false
    && typeof item.size_in_bytes === 'number' && Number.isSafeInteger(item.size_in_bytes)
    && item.size_in_bytes > 0 && item.size_in_bytes <= 10_000_000_000, 'x-artifact-binding');
  return { id: A.id(item.id), bytes: item.size_in_bytes, digest: A.text(item.digest, A.DIGEST, 'x-artifact-digest') };
}

export async function hostCall(transport: Transport, verb: string, args: string[]): Promise<Record<string, unknown>> {
  const response = await transport(command(verb, args));
  const value = A.object(A.parseJson(response.stdout, 2 * 1024 ** 2));
  if (response.code !== 0 || value.denied !== undefined)
    throw new A.AuthorityError(typeof value.denied === 'string' && HOST_DENIAL_CODES.includes(value.denied)
      ? value.denied : 'x-host-denied');
  return value;
}

export function refreshReceipt(input: unknown, req: XRequest, intent: string): Record<string, unknown> {
  const value = A.exact(input, ['schema', 'admission_sha256', 'container_id', 'username', 'intent', 'phase', 'result']);
  A.text(value.admission_sha256, /^sha256:[0-9a-f]{64}$(?![\s\S])/u, 'x-refresh-admission');
  A.text(value.container_id, /^[0-9a-f]{64}$(?![\s\S])/u, 'x-refresh-container');
  A.text(intent, /^[1-9][0-9]{0,14}$(?![\s\S])/u, 'x-refresh-intent');
  A.requireValue(value.schema === 'social-monitor-x-session-refresh-receipt-v1' && value.phase === 'finished'
    && value.username === req.username && value.intent === intent
    && (value.result === 'updated' || value.result === 'unchanged' || value.result === 'refused'), 'x-refresh-receipt');
  return value;
}

export function verifyReceipt(input: unknown, req: XRequest): Record<string, unknown> {
  const value = A.exact(input, ['verified', 'sha', 'ci_run_id', 'archive_sha256', 'image_id', 'container_id', 'scope']);
  A.text(value.archive_sha256, /^sha256:[0-9a-f]{64}$(?![\s\S])/u, 'x-verify-archive');
  A.text(value.image_id, /^sha256:[0-9a-f]{64}$(?![\s\S])/u, 'x-verify-image');
  A.text(value.container_id, /^[0-9a-f]{64}$(?![\s\S])/u, 'x-verify-container');
  A.requireValue(value.verified === true && value.sha === req.sha && value.ci_run_id === req.run
    && Array.isArray(value.scope) && value.scope.length === 1 && value.scope[0] === 'social-x-collector', 'x-verify-receipt');
  return value;
}

export interface XArtifactBinding { image_id: string; archive_sha256: string; ci_run_attempt: string }
export function releaseReceipt(input: unknown, req: XRequest, artifact?: XArtifactBinding): Record<string, unknown> {
  const value = A.exact(input, ['schema', 'sha', 'ci_run_id', 'archive_sha256', 'image_id', 'ci_run_attempt',
    'admission_sha256', 'scope', 'container_id', 'active_image_id', 'previous_image_id', 'database',
    'runtime_sha256', 'snapshot_sha256', 'outcome', 'started_at_ns']);
  for (const key of ['archive_sha256', 'image_id', 'admission_sha256', 'active_image_id', 'previous_image_id',
    'runtime_sha256', 'snapshot_sha256']) A.text(value[key], /^sha256:[0-9a-f]{64}$(?![\s\S])/u, 'x-receipt-digest');
  A.text(value.container_id, /^[0-9a-f]{64}$(?![\s\S])/u, 'x-receipt-container');
  A.text(value.ci_run_attempt, /^[1-9][0-9]{0,14}$(?![\s\S])/u, 'x-receipt-attempt');
  const database = A.exact(value.database, ['relative', 'device', 'inode']);
  const relative = A.text(database.relative, /^[A-Za-z0-9_./-]{1,200}$(?![\s\S])/u, 'x-receipt-database');
  A.requireValue(relative.split('/').every(part => part !== '' && part !== '.' && part !== '..')
    && typeof database.device === 'number' && Number.isInteger(database.device) && database.device >= 0
    && typeof database.inode === 'number' && Number.isInteger(database.inode) && database.inode > 0, 'x-receipt-database');
  // Nanoseconds exceed JS's safe arithmetic range. Validate the integer shape;
  // main persists the original host bytes, never a reserialized rounded value.
  A.requireValue(typeof value.started_at_ns === 'number' && Number.isInteger(value.started_at_ns)
    && value.started_at_ns > 0, 'x-receipt-start');
  const outcome = req.action === 'recover' ? value.outcome : req.action === 'rollback' ? 'rolled-back' : 'activated';
  A.requireValue((outcome === 'activated' || outcome === 'rolled-back')
    && value.schema === 'social-monitor-x-release-receipt-v1' && value.sha === req.sha
    && value.ci_run_id === req.run && value.outcome === outcome
    && value.active_image_id === value[outcome === 'rolled-back' ? 'previous_image_id' : 'image_id']
    && Array.isArray(value.scope) && value.scope.length === 1 && value.scope[0] === 'social-x-collector', 'x-receipt');
  if (artifact) A.requireValue(value.image_id === artifact.image_id && value.archive_sha256 === artifact.archive_sha256
    && value.ci_run_attempt === artifact.ci_run_attempt, 'x-receipt-artifact');
  return value;
}

async function auth(transport: Transport, req: XRequest, lease: string, token?: string): Promise<void> {
  const bytes = Buffer.from(JSON.stringify({ lease, ...(token === undefined ? {} : { token }) }));
  try {
    const response = await transport(command(token === undefined ? 'x-github-auth-clear' : 'x-github-auth', [req.sha, req.run]),
      async function* () { yield bytes; });
    const value = A.object(A.parseJson(response.stdout, 4096));
    A.requireValue(response.code === 0 && value.sha === req.sha && value.ci_run_id === req.run
      && (token === undefined ? typeof value.cleared === 'boolean' : value.configured === true), 'x-auth-denied');
  } finally { bytes.fill(0); }
}

export async function converge(req: XRequest, transport: Transport, artifact?: XArtifactBinding): Promise<Record<string, unknown>> {
  A.requireValue(req.action === 'activate' || req.action === 'rollback' || req.action === 'recover', 'x-release-action');
  const end = Date.now() + 180_000;
  while (true) {
    const value = await hostCall(transport, 'x-' + req.action, [req.sha, req.run]);
    if (value.phase !== 'draining' && value.phase !== 'starting') {
      return releaseReceipt(value, req, artifact);
    }
    A.requireValue(value.sha === req.sha && value.ci_run_id === req.run && Date.now() < end, 'x-observation-deadline');
    // Only a successful response authorizes the next observation. Transport errors
    // escape immediately; neither an unknown cutover nor refresh is blindly retried.
    await new Promise<void>(accept => setTimeout(accept, 2000));
  }
}

async function provision(directory: string, env: NodeJS.ProcessEnv) {
  const host = A.text(env.HETZNER_HOST, /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/u, 'runner-host');
  const port = Number(A.text(env.HETZNER_PORT, /^[1-9][0-9]{0,4}$/u, 'runner-port'));
  A.requireValue(port <= 65535, 'runner-port');
  for (const key of ['HETZNER_PRIVATE_KEY', 'HETZNER_KNOWN_HOSTS'])
    A.requireValue(typeof env[key] === 'string' && Buffer.byteLength(env[key]) > 0
      && Buffer.byteLength(env[key]) <= 1024 * 1024, 'runner-secret-bounds');
  const key = join(directory, 'key'), hosts = join(directory, 'known_hosts');
  await writeFile(key, env.HETZNER_PRIVATE_KEY as string, { mode: 0o600, flag: 'wx' });
  await writeFile(hosts, env.HETZNER_KNOWN_HOSTS as string, { mode: 0o600, flag: 'wx' });
  const path = join(directory, 'runner.json');
  await writeFile(path, JSON.stringify({ host, port, user: 'sm-release', private_key: key, known_hosts: hosts }), { mode: 0o600, flag: 'wx' });
  return runnerConfig(path);
}

export async function main(env: NodeJS.ProcessEnv): Promise<void> {
  const event = A.parseJson(await boundedBytes(A.text(env.GITHUB_EVENT_PATH, /^\/[a-zA-Z0-9_./-]+$/u, 'event-path'), 1024 * 1024));
  const req = request(event, env), root = A.text(env.RUNNER_TEMP, /^\/[a-zA-Z0-9_./-]+$/u, 'runner-temp');
  await canonical(root);
  A.text(env.TRUSTED_MAIN, A.SHA, 'trusted-main');
  const scratch = await mkdtemp(join(root, 'hetzner-x-')), lease = randomBytes(16).toString('hex');
  const receipt = join(root, 'hetzner-x-receipt.json');
  let transport: Transport | undefined, authAttempted = false, receiptBytes = Buffer.alloc(0);
  let artifactBinding: XArtifactBinding | undefined;
  try {
    const rawTransport = sshTransport(await provision(scratch, env));
    transport = async (wire, source) => {
      const result = await rawTransport(wire, source);
      if (/^x-(?:activate|recover|rollback|verify|session-refresh) /u.test(wire)) receiptBytes = Buffer.from(result.stdout);
      return result;
    };
    if (req.action === 'activate') {
      A.requireValue(req.sha === env.TRUSTED_MAIN, 'x-not-current-main');
      const get = A.githubGet(env), decision = await A.observeAuthority(get, req.run);
      A.requireValue(decision.phase === 'ready' && decision.authority.sha === req.sha, 'x-ci-authority');
      const base = decision.authority, artifact = await xArtifact(get, base), zip = join(scratch, 'artifact.zip');
      await download(artifact, zip, env);
      const hashed = await checksum(zip, 10_000_000_000);
      A.requireValue(hashed.digest === artifact.digest && hashed.bytes === artifact.bytes, 'x-artifact-digest');
      const unpacked = spawnSync('/usr/bin/unzip', ['-p', zip, 'manifest.json'], { encoding: 'buffer', maxBuffer: 65536, timeout: 10000 });
      A.requireValue(unpacked.status === 0 && !unpacked.error, 'x-manifest-read');
      const manifest = A.exact(A.parseJson(unpacked.stdout, 65536), ['sha256', 'imageId', 'revision', 'runId', 'runAttempt']);
      A.requireValue(manifest.revision === req.sha && manifest.runId === req.run && manifest.runAttempt === String(base.attempt), 'x-manifest-binding');
      const image = A.text(manifest.imageId, A.DIGEST, 'x-image');
      artifactBinding = { image_id: image, archive_sha256: artifact.digest, ci_run_attempt: String(base.attempt) };
      const repeated = await A.observeAuthority(get, req.run);
      A.requireValue(repeated.phase === 'ready', 'x-ci-authority'); A.sameAuthority(base, repeated.authority);
      A.requireValue(JSON.stringify(await xArtifact(get, base)) === JSON.stringify(artifact), 'x-artifact-race');
      authAttempted = true;
      await auth(transport, req, lease, A.text(env.GH_TOKEN, /^[!-~]{20,2048}$/u, 'github-token'));
      const received = await transport(command('x-receive', [req.sha, req.run, String(base.attempt), artifact.digest, image, String(artifact.bytes)]), () => createReadStream(zip));
      const imported = A.object(A.parseJson(received.stdout));
      A.requireValue(received.code === 0 && imported.sha === req.sha && imported.image_id === image
        && imported.archive_sha256 === artifact.digest, 'x-receive-denied');
      await hostCall(transport, 'x-admit', [req.sha, req.run]);
    }
    let result = req.action === 'session-refresh'
      ? await hostCall(transport, 'x-session-refresh', [req.sha, req.run, req.username, A.text(env.GITHUB_RUN_ID, A.RUN, 'x-intent')])
      : req.action === 'verify' ? await hostCall(transport, 'x-verify', [req.sha, req.run])
      : await converge(req, transport, artifactBinding);
    if (req.action === 'session-refresh') result = refreshReceipt(result, req, A.text(env.GITHUB_RUN_ID, A.RUN, 'x-intent'));
    if (req.action === 'verify') result = verifyReceipt(result, req);
    await writeFile(receipt, receiptBytes, { mode: 0o600, flag: 'wx' });
    if (req.action === 'session-refresh') A.requireValue(result.result !== 'refused', 'x-refresh-refused');
  } finally {
    try { if (transport && authAttempted) await auth(transport, req, lease); }
    finally { await rm(scratch, { recursive: true, force: true }); }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.env).catch(error => {
    const reason = error instanceof A.AuthorityError ? error.code : 'x-unknown';
    process.stderr.write(JSON.stringify({ phase: 'denied', reason }) + '\n');
    process.exitCode = 1;
  });
}
