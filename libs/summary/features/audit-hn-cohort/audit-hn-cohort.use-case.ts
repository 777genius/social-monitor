import { DomainError, err, ok, tenantId, workspaceId, type Result, type TenantScope } from "@social-monitor/shared-kernel";
import type { HnCohortAuditCatalog, HnCohortAuditQuery } from "../../application/contracts/hn-cohort-audit";
import type { HnCohortAuditReport } from "../../domain/hn-cohort-audit";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const isUuid = (value: unknown): value is string => typeof value === "string" && uuid.test(value);
const iso = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u;
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).sort().join(",") === [...keys].sort().join(",");
// Check the caller's calendar fields before offset conversion can change its date or time.
const timestamp = (value: unknown): value is string => typeof value === "string" && iso.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(`${value.slice(0, 19)}Z`).toISOString().slice(0, 19) === value.slice(0, 19);
const safeUrl = (value: unknown) => {
  if (value === null) return true;
  if (typeof value !== "string" || new TextEncoder().encode(value).length > 8192 || [...value].some(character => {
    const code = character.charCodeAt(0);
    return code <= 32 || (code >= 127 && code <= 159);
  })) return false;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && url.username === "" && url.password === "";
  } catch { return false; }
};

export class AuditHnCohortUseCase {
  constructor(private readonly catalog: HnCohortAuditCatalog) {}

  async execute(scope: TenantScope, input: unknown): Promise<Result<HnCohortAuditReport, DomainError>> {
    if (![scope.tenantId, scope.workspaceId].every(isUuid) || !object(input) ||
        !exactKeys(input, ["interestId", "sourceBindingId", "scanPolicyId", "startedAt", "endedAt", "expectedBindingConfigSha256", "candidates"]) ||
        !isUuid(input.interestId) || !isUuid(input.sourceBindingId) || !isUuid(input.scanPolicyId) ||
        !timestamp(input.startedAt) || !timestamp(input.endedAt) || Date.parse(input.startedAt) >= Date.parse(input.endedAt) ||
        Date.parse(input.endedAt) - Date.parse(input.startedAt) > 7 * 86400000 ||
        typeof input.expectedBindingConfigSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(input.expectedBindingConfigSha256) ||
        !Array.isArray(input.candidates) || input.candidates.length < 1 || input.candidates.length > 200) {
      return err(new DomainError("validation.failed", "Invalid HN cohort audit input"));
    }
    const start = Date.parse(input.startedAt), end = Date.parse(input.endedAt), ids = new Set<string>();
    for (const candidate of input.candidates as unknown[]) {
      if (!object(candidate) || !exactKeys(candidate, ["externalId", "publishedAt", "observedExternalUrl"]) ||
          typeof candidate.externalId !== "string" || !/^hn:[1-9]\d{0,15}$/u.test(candidate.externalId) ||
          !Number.isSafeInteger(Number(candidate.externalId.slice(3))) || ids.has(candidate.externalId) ||
          !timestamp(candidate.publishedAt) || Date.parse(candidate.publishedAt) < start || Date.parse(candidate.publishedAt) >= end ||
          !safeUrl(candidate.observedExternalUrl)) {
        return err(new DomainError("validation.failed", "Invalid HN cohort audit input"));
      }
      ids.add(candidate.externalId);
    }
    if (new TextEncoder().encode(JSON.stringify(input)).length > 65536) {
      return err(new DomainError("validation.failed", "Invalid HN cohort audit input"));
    }
    const query = Object.freeze({ ...input, ...scope,
      tenantId: tenantId(scope.tenantId.toLowerCase()), workspaceId: workspaceId(scope.workspaceId.toLowerCase()),
      interestId: input.interestId.toLowerCase(), sourceBindingId: input.sourceBindingId.toLowerCase(), scanPolicyId: input.scanPolicyId.toLowerCase(),
      candidates: Object.freeze(input.candidates.map(candidate => Object.freeze({ ...candidate }))),
    }) as HnCohortAuditQuery;
    try { return ok(await this.catalog.audit(query)); }
    catch { return err(new DomainError("external.dependency_unavailable", "HN cohort audit is unavailable")); }
  }
}
