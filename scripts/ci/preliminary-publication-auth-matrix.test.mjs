import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { preliminaryPublicationAuthViolations } from '../lib/preliminary-publication-auth-matrix.mjs';

const matrix = JSON.parse(readFileSync('ops/security/production-auth-matrix.json', 'utf8'));
const operations = matrix.surfaces.flatMap(surface => surface.operations)
  .filter(operation => operation.path.startsWith('/preliminary-'));

test('all seven preliminary operations keep exact durable JWT read/write policies', () => {
  assert.equal(operations.length, 7);
  for (const operation of operations) assert.deepEqual(preliminaryPublicationAuthViolations(operation), []);
});

test('preliminary matrix rejects weaker credentials, missing durable membership and changed actions', () => {
  for (const operation of operations) {
    for (const change of [
      { apiKeyScope: 'read:summaries' },
      { authModes: ['bearer-oidc-jwt', 'workspace-role-dev-test'] },
      { authModes: ['workspace-role-dev-test'] },
      { durableMembershipRequired: false },
      { durableMembershipRequired: undefined },
      { action: 'interests.read' },
    ]) {
      assert.ok(preliminaryPublicationAuthViolations({ ...operation, ...change }).length > 0);
    }
  }
});

test('publish and withdraw cannot acquire member/viewer access; reads retain their current readers', () => {
  for (const operation of operations) {
    const roles = operation.roles.length === 2 ? ['owner', 'admin', 'member'] : ['owner', 'admin'];
    assert.ok(preliminaryPublicationAuthViolations({ ...operation, roles }).length > 0);
  }
});

test('legacy and unknown operations still require the original matrix validator', () => {
  assert.equal(preliminaryPublicationAuthViolations({ method: 'GET', path: '/identity/api-keys' }), null);
  assert.equal(preliminaryPublicationAuthViolations({ method: 'POST', path: '/preliminary-unknown' }), null);
});
