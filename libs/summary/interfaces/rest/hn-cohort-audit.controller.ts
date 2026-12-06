import { Body, Controller, Header, Headers, HttpCode, Post } from "@nestjs/common";
import { ApiBearerAuth, ApiBody, ApiHeader, ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { UserWorkspaceRequestAuthorizer } from "@social-monitor/identity/interfaces/authorization/user-workspace-request.authorizer";
import { ApiKeyRequestAuthorizer } from "@social-monitor/identity/interfaces/rest/api-key-request-authorizer";
import { DomainError, requireTenantScope } from "@social-monitor/shared-kernel";
import { AuditHnCohortUseCase } from "../../features/audit-hn-cohort/audit-hn-cohort.use-case";
import { HnCohortAuditDto, HnCohortAuditInputDto } from "./hn-cohort-audit.dto";

@ApiTags("reader-summaries")
@Controller("reader-posts")
export class HnCohortAuditController {
  constructor(private readonly audit: AuditHnCohortUseCase, private readonly users: UserWorkspaceRequestAuthorizer,
    private readonly keys: ApiKeyRequestAuthorizer) {}

  @Post("hn-cohort-audit")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  @ApiBearerAuth()
  @ApiHeader({ name: "x-tenant-id", required: true })
  @ApiHeader({ name: "x-workspace-id", required: true })
  @ApiHeader({ name: "content-length", required: true, description: "Uncompressed JSON request bytes, 1..65536. Chunked and encoded requests are refused." })
  @ApiOperation({ summary: "Read-only aggregate HN cohort observation; no upstream, eligibility or recovery authorization.", description: "Private body, at most 200 distinct HN IDs, half-open window [startedAt,endedAt) at most seven days. Requires fixed Content-Length and uncompressed application/json; raw and decoded UTF8 bounds are 64KiB." })
  @ApiBody({ type: HnCohortAuditInputDto })
  @ApiOkResponse({ type: HnCohortAuditDto })
  async read(
    @Headers("x-tenant-id") tenantHeader: string | undefined,
    @Headers("x-workspace-id") workspaceHeader: string | undefined,
    @Headers("authorization") authorization: string | undefined,
    @Headers("content-length") length: string | undefined,
    @Headers("transfer-encoding") transferEncoding: string | undefined,
    @Headers("content-encoding") contentEncoding: string | undefined,
    @Headers("content-type") contentType: string | undefined,
    @Body() body: unknown,
  ): Promise<HnCohortAuditDto> {
    const scope = requireTenantScope({ tenantIdHeader: tenantHeader, workspaceIdHeader: workspaceHeader });
    const principal = await this.users.authorize({ ...scope, authorizationHeader: authorization, operation: "feed.read" });
    if (principal.membershipSource !== "durable") throw new DomainError("authorization.denied", "HN cohort audit requires current workspace membership");
    await this.keys.authorizeUser({ ...scope, authorizationHeader: authorization, requiredScope: "read:feed", operation: "feed.read" });
    if (length === undefined || !/^[1-9]\d{0,4}$/u.test(length) || Number(length) > 65536 || transferEncoding !== undefined ||
        (contentEncoding !== undefined && contentEncoding !== "identity") || !/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(contentType ?? "")) {
      throw new DomainError("validation.failed", "Invalid HN cohort audit request encoding or size");
    }
    const result = await this.audit.execute(scope, body);
    if (!result.ok) throw result.error;
    return result.value;
  }
}
