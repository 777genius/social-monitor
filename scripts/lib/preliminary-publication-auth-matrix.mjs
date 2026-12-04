const readerRoles = ['owner', 'admin', 'member', 'viewer'];
const editorRoles = ['owner', 'admin'];
const policies = new Map([
  ['POST /preliminary-source-references', ['reader-summaries.read', readerRoles]],
  ['POST /preliminary-summary-previews', ['reader-summaries.read', readerRoles]],
  ['GET /preliminary-publications/{publicationId}', ['reader-summaries.read', readerRoles]],
  ['GET /preliminary-publication-days', ['reader-summaries.read', readerRoles]],
  ['POST /preliminary-publication-requests', ['preliminary_publications.publish', editorRoles]],
  ['POST /preliminary-publication-requests/reconcile', ['preliminary_publications.publish', editorRoles]],
  ['POST /preliminary-publications/{publicationId}/withdraw', ['preliminary_publications.withdraw', editorRoles]],
]);

/** Exact preliminary operations require durable JWT membership even in local
 * runtimes. All other operations retain the existing matrix validation. */
export function preliminaryPublicationAuthViolations(operation) {
  const expected = policies.get(`${operation.method} ${operation.path}`);
  if (expected === undefined) return null;
  const issues = [];
  if (operation.apiKeyScope !== undefined || operation.durableMembershipRequired !== true ||
      !Array.isArray(operation.authModes) || operation.authModes.length !== 1 ||
      operation.authModes[0] !== 'bearer-oidc-jwt') {
    issues.push('must require durable JWT membership without API-key or dev-role alternatives');
  }
  const [action, roles] = expected;
  if (operation.action !== action) issues.push(`must use action ${action}`);
  if (!Array.isArray(operation.roles) || operation.roles.length !== roles.length ||
      roles.some(role => !operation.roles.includes(role))) {
    issues.push(`must retain exactly these roles: ${roles.join(', ')}`);
  }
  return issues;
}
