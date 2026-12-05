import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { array, DIGEST, directory, exact, fileHash, localImageManifest, need, object, same, SHA } from './candidate-runtime-contract.mts';
import type { LocalImageManifest, Row } from './candidate-runtime-contract.mts';

export interface LocalArchiveBinding {
  sha: string; source_tree: string; provenance: 'hetzner-local';
  image_id: string; archive_sha256: string; archive: string;
}

/** Validate the actual saved image and migration graph. This is TEST evidence only. */
export async function inspectLocalArchive(source: string, binding: LocalArchiveBinding, targetSource: string): Promise<LocalImageManifest> {
  const b = exact(binding, ['sha', 'source_tree', 'provenance', 'image_id', 'archive_sha256', 'archive']);
  const matches = (pattern: RegExp, value: unknown): value is string =>
    typeof value === 'string' && value.match(pattern)?.[0] === value;
  need(matches(SHA, b.sha) && matches(SHA, b.source_tree)
    && b.provenance === 'hetzner-local' && matches(DIGEST, b.image_id)
    && matches(DIGEST, b.archive_sha256)
    && typeof b.archive === 'string' && path.isAbsolute(b.archive), 'local-archive-binding');
  // The archive parser uses temporary layer files beside the input. Restrict all
  // such writes to a dedicated private TEST directory, never a live archive.
  const parent = path.dirname(b.archive);
  need(path.basename(parent).startsWith('TEST-') && [source, targetSource].every(checkout =>
    parent !== checkout && !parent.startsWith(checkout + path.sep)), 'local-archive-test-directory');
  await directory(parent, true);
  const bytes = await fileHash(b.archive, 10_000_000_000);
  need(bytes.sha256 === b.archive_sha256, 'local-archive-changed');
  const result = spawnSync('python3', ['-I', '-B', path.join(source, 'ops/release/hetzner/image_local_archive.py'),
    b.archive, b.archive_sha256, b.image_id, b.sha, b.source_tree, '/app/prisma/migrations'], {
    env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/nonexistent', LC_ALL: 'C' },
    encoding: 'utf8', timeout: 300_000, maxBuffer: 4_000_000,
  });
  need(!result.error && result.status === 0, 'local-archive-validation');
  const observed = exact(JSON.parse(result.stdout) as unknown, ['migrations', 'image_graph']);
  need((await fileHash(b.archive, 10_000_000_000)).sha256 === bytes.sha256, 'local-archive-changed');
  return localImageManifest({ sha: b.sha, source_tree: b.source_tree, provenance: b.provenance,
    image_id: b.image_id, archive_sha256: b.archive_sha256, archive_bytes: bytes.bytes, ...observed });
}

/** Match Docker's loaded image to the verified archive without inventing a CI label. */
export function localImage(value: unknown, m: LocalImageManifest): Row {
  const rows = array(value); need(rows.length === 1, 'local-image-count');
  const v = object(rows[0]), c = object(v.Config), labels = object(c.Labels);
  // Docker may retain tag annotations on the descriptor; content identity is
  // its digest, media type and byte size, as in the installed host observer.
  const descriptorIdentity = (value: unknown): unknown => value == null ? value : Object.fromEntries(
    Object.entries(object(value)).filter(([key]) => ['digest', 'mediaType', 'size'].includes(key)));
  need(v.Id === m.image_id && v.Os === 'linux' && v.Architecture === 'amd64'
    && labels['org.opencontainers.image.revision'] === m.sha
    && labels['org.social-monitor.tree'] === m.source_tree
    && labels['org.social-monitor.build-origin'] === 'hetzner-local'
    && !Object.hasOwn(labels, 'social-monitor.ci-run-id')
    && object(v.RootFS).Type === 'layers' && same(object(v.RootFS).Layers, m.image_graph.diff_ids)
    && same(descriptorIdentity(v.Descriptor), descriptorIdentity(m.image_graph.descriptor))
    && Object.keys(object(c.Volumes ?? {})).length === 0,
    'local-image-binding');
  return v;
}
