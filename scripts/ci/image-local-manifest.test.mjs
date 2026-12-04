import assert from 'node:assert/strict';
import { test } from 'node:test';
import { localImageManifest, manifest } from './candidate-runtime-contract.mts';
import { localImage } from './image-local-archive.mts';

const digest = value => `sha256:${value.repeat(64)}`;
const descriptor = (mediaType, hash) => ({ mediaType, digest: digest(hash), size: 1 });
const input = () => ({
  sha: 'a'.repeat(40), source_tree: 'b'.repeat(40), provenance: 'hetzner-local',
  image_id: digest('1'), archive_sha256: digest('2'), archive_bytes: 100,
  migrations: [{ name: '20260101000000_initial', checksum: '3'.repeat(64) }],
  image_graph: { kind: 'oci-manifest', root_digest: digest('1'),
    descriptor: descriptor('application/vnd.oci.image.manifest.v1+json', '1'),
    config_digest: digest('4'), config: descriptor('application/vnd.oci.image.config.v1+json', '4'),
    layers: [descriptor('application/vnd.oci.image.layer.v1.tar', '5')], diff_ids: [digest('6')] },
});

test('loaded local image must match its complete archive graph and honest labels', () => {
  const m = localImageManifest(input());
  const row = { Id: m.image_id, Os: 'linux', Architecture: 'amd64', Descriptor: m.image_graph.descriptor,
    RootFS: { Type: 'layers', Layers: m.image_graph.diff_ids }, Config: { Volumes: {}, Labels: {
      'org.opencontainers.image.revision': m.sha, 'org.social-monitor.tree': m.source_tree,
      'org.social-monitor.build-origin': 'hetzner-local' } } };
  assert.equal(localImage([row], m).Id, m.image_id);
  for (const mutate of [v => { v.Config.Labels['social-monitor.ci-run-id'] = '1'; },
    v => { v.Config.Labels['org.social-monitor.tree'] = 'c'.repeat(40); },
    v => { v.Config.Labels['org.social-monitor.build-origin'] = 'github'; },
    v => { v.RootFS.Layers = [digest('8')]; }, v => { v.Descriptor.digest = digest('9'); },
    v => { v.Config.Volumes = { '/app': {} }; }]) {
    const changed = globalThis.structuredClone(row); mutate(changed); assert.throws(() => localImage([changed], m));
  }
});

test('local evidence retains explicit provenance and rejects fabricated CI identity', () => {
  assert.deepEqual(localImageManifest(input()), input());
  for (const mutate of [v => { v.ci_run_id = '1'; }, v => { v.source_tree = 'bad'; },
    v => { v.sha += '\n'; }, v => { v.source_tree += '\n'; }, v => { v.image_id += '\n'; },
    v => { v.archive_sha256 += '\n'; },
    v => { v.provenance = 'github'; }, v => { v.image_graph.root_digest = digest('7'); },
    v => { v.migrations[0].checksum = 'bad'; }]) {
    const value = input(); mutate(value); assert.throws(() => localImageManifest(value));
  }
  assert.throws(() => manifest(input()));
});

test('tag annotations do not change content identity, but descriptor fields still bind', () => {
  for (const metadata of [false, true]) {
    const value = input();
    if (metadata) Object.assign(value.image_graph.descriptor, {
      platform: { os: 'linux', architecture: 'amd64' },
      annotations: { 'org.opencontainers.image.created': '2026-01-01T00:00:00Z' } });
    const m = localImageManifest(value);
    const row = { Id: m.image_id, Os: 'linux', Architecture: 'amd64',
      Descriptor: { ...m.image_graph.descriptor, annotations: {
        'io.containerd.image.name': 'example.invalid/synthetic-image:test',
        'org.opencontainers.image.ref.name': 'test' } },
      RootFS: { Type: 'layers', Layers: m.image_graph.diff_ids }, Config: { Labels: {
        'org.opencontainers.image.revision': m.sha, 'org.social-monitor.tree': m.source_tree,
        'org.social-monitor.build-origin': 'hetzner-local' } } };
    assert.equal(localImage([row], m).Id, m.image_id);
    for (const [key, value] of [['digest', digest('9')], ['mediaType', 'application/invalid'], ['size', 2]]) {
      const changed = globalThis.structuredClone(row); changed.Descriptor[key] = value;
      assert.throws(() => localImage([changed], m), /local-image-binding/);
      const missing = globalThis.structuredClone(row); delete missing.Descriptor[key];
      assert.throws(() => localImage([missing], m), /local-image-binding/);
    }
  }
});
