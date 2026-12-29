type MatrixOperation = Readonly<{ method?: unknown; path?: unknown; action?: unknown; apiKeyScope?: unknown;
  authModes?: unknown; durableMembershipRequired?: unknown; roles?: unknown }>;

/** Exact audit-only contract. Other operations retain their existing guards. */
export function readerPostAssessmentAuditAuthViolations(operation: MatrixOperation): readonly string[] | null {
  if (operation.method !== "GET" || operation.path !== "/reader-posts/assessment-audit") return null;
  const errors: string[] = [];
  const roles = ["owner", "admin", "member", "viewer"];
  if (operation.action !== "feed.read") errors.push("must retain feed.read authorization");
  if (operation.apiKeyScope !== undefined || operation.durableMembershipRequired !== true ||
    !Array.isArray(operation.authModes) || operation.authModes.length !== 1 || operation.authModes[0] !== "bearer-oidc-jwt") {
    errors.push("must require durable JWT membership without API-key or development-role alternatives");
  }
  if (!Array.isArray(operation.roles) || operation.roles.length !== roles.length ||
    roles.some(role => !(operation.roles as unknown[]).includes(role))) errors.push("must retain the existing feed reader roles");
  return errors;
}
