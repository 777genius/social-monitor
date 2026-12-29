import { Controller, Get, Header, Headers, Inject, Query } from "@nestjs/common";
import { ApiBearerAuth, ApiHeader, ApiOkResponse, ApiOperation, ApiQuery, ApiTags } from "@nestjs/swagger";
import { UserWorkspaceRequestAuthorizer } from "@social-monitor/identity/interfaces/authorization/user-workspace-request.authorizer";
import { ApiKeyRequestAuthorizer, hasBearerAuthorizationHeader } from "@social-monitor/identity/interfaces/rest/api-key-request-authorizer";
import { ApiKeyOrWorkspaceRoleAuth } from "@social-monitor/identity/interfaces/rest/api-key-openapi.decorators";
import { WorkspaceRoleHeaderParser } from "@social-monitor/identity/interfaces/authorization/workspace-role-header.parser";
import { WORKSPACE_AUTHORIZATION_POLICY, type WorkspaceAuthorizationPolicyPort } from "@social-monitor/identity/ports";
import { parsePaginationLimit } from "@social-monitor/platform-request-context";
import { DomainError, requireTenantScope } from "@social-monitor/shared-kernel";
import { ListReaderPostsUseCase } from "../../features/list-reader-posts/list-reader-posts.use-case";
import { ReaderPostsPageDto } from "./reader-posts.dto";
import { AuditReaderPostAssessmentsUseCase } from "../../features/audit-reader-post-assessments/audit-reader-post-assessments.use-case";
import { ReaderPostAssessmentAuditDto } from "./reader-post-assessment-audit.dto";

@ApiTags("reader-summaries")
@Controller("reader-posts")
export class ReaderPostsController {
  constructor(private readonly posts: ListReaderPostsUseCase,
    private readonly keys: ApiKeyRequestAuthorizer,
    @Inject(WORKSPACE_AUTHORIZATION_POLICY) private readonly policy: WorkspaceAuthorizationPolicyPort,
    private readonly roles: WorkspaceRoleHeaderParser,
    private readonly audit: AuditReaderPostAssessmentsUseCase,
    private readonly userAuthorizer: UserWorkspaceRequestAuthorizer) {}

  @Get("assessment-audit")
  @Header("Cache-Control", "no-store")
  @ApiBearerAuth()
  @ApiOperation({ summary: "Audit saved current assessment outcomes for one selected-interest window; read-only, no model calls or repairs." })
  @ApiHeader({ name: "x-tenant-id", required: true })
  @ApiHeader({ name: "x-workspace-id", required: true })
  @ApiQuery({ name: "startedAt", required: true, type: String })
  @ApiQuery({ name: "endedAt", required: true, type: String })
  @ApiQuery({ name: "interestId", required: true, type: String })
  @ApiOkResponse({ type: ReaderPostAssessmentAuditDto })
  async assessmentAudit(
    @Headers("x-tenant-id") tenantHeader: string | undefined,
    @Headers("x-workspace-id") workspaceHeader: string | undefined,
    @Headers("authorization") authorization: string | undefined,
    @Query("startedAt") startedAt: string | undefined,
    @Query("endedAt") endedAt: string | undefined,
    @Query("interestId") interestId: string | undefined,
  ): Promise<ReaderPostAssessmentAuditDto> {
    const scope = requireTenantScope({ tenantIdHeader: tenantHeader, workspaceIdHeader: workspaceHeader });
    const principal = await this.userAuthorizer.authorize({ ...scope, authorizationHeader: authorization, operation: "feed.read" });
    if (principal.membershipSource !== "durable") {
      throw new DomainError("authorization.denied", "Assessment audit requires current workspace membership");
    }
    await this.keys.authorizeUser({ authorizationHeader: authorization, ...scope,
      requiredScope: "read:feed", operation: "feed.read" });
    const result = await this.audit.execute({ ...scope, interestId: interestId ?? "",
      startedAt: new Date(startedAt ?? ""), endedAt: new Date(endedAt ?? "") });
    if (!result.ok) throw result.error;
    return result.value;
  }

  @Get()
  @ApiOperation({ summary: "Browse all collected posts in a period using saved assessments; no model calls." })
  @ApiHeader({ name: "x-tenant-id", required: true })
  @ApiHeader({ name: "x-workspace-id", required: true })
  @ApiKeyOrWorkspaceRoleAuth({ apiKeyScope: "read:feed", workspaceRoleDescription: "Workspace feed read access." })
  @ApiQuery({ name: "startedAt", required: true, type: String })
  @ApiQuery({ name: "endedAt", required: true, type: String })
  @ApiQuery({ name: "interestId", required: false, type: String })
  @ApiQuery({ name: "order", required: false, enum: ["model", "likes"] })
  @ApiQuery({ name: "limit", required: false, type: Number })
  @ApiQuery({ name: "excludedProviders", required: false, type: String })
  @ApiQuery({ name: "cursor", required: false, type: String })
  @ApiOkResponse({ type: ReaderPostsPageDto })
  async list(
    @Headers("x-tenant-id") tenantHeader: string | undefined,
    @Headers("x-workspace-id") workspaceHeader: string | undefined,
    @Headers("x-workspace-role") workspaceRole: string | undefined,
    @Headers("authorization") authorization: string | undefined,
    @Query("startedAt") startedAt: string | undefined,
    @Query("endedAt") endedAt: string | undefined,
    @Query("interestId") interestId: string | undefined,
    @Query("order") order: string | undefined,
    @Query("limit") limit: string | undefined,
    @Query("cursor") cursor: string | undefined,
    @Query("excludedProviders") excludedProviders: string | undefined,
  ): Promise<ReaderPostsPageDto> {
    const scope = await this.authorize(tenantHeader, workspaceHeader, workspaceRole, authorization);
    if (order !== undefined && order !== "model" && order !== "likes") {
      throw new DomainError("validation.failed", "Invalid post order");
    }
    if (interestId !== undefined && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(interestId)) {
      throw new DomainError("validation.failed", "Invalid interest id");
    }
    if (excludedProviders !== undefined && (excludedProviders.length > 1000 || !/^[a-z0-9_,.-]*$/i.test(excludedProviders))) {
      throw new DomainError("validation.failed", "Invalid provider filter");
    }
    const result = await this.posts.execute({ ...scope, interestId,
      startedAt: new Date(startedAt ?? ""), endedAt: new Date(endedAt ?? ""),
      order: order ?? "model", cursor, excludedProviders: excludedProviders?.split(","),
      limit: parsePaginationLimit(limit, { defaultLimit: 12, invalidMessage: "Post page limit must be between 1 and 100" }),
    });
    if (!result.ok) throw result.error;
    return result.value;
  }

  private async authorize(tenantHeader: string | undefined, workspaceHeader: string | undefined,
    workspaceRole: string | undefined, authorization: string | undefined) {
    const scope = requireTenantScope({ tenantIdHeader: tenantHeader, workspaceIdHeader: workspaceHeader });
    if (hasBearerAuthorizationHeader(authorization)) {
      await this.keys.authorize({ authorizationHeader: authorization,
        ...scope, requiredScope: "read:feed", operation: "feed.read" });
    } else {
      const authorized = this.policy.authorize({ ...scope, action: "feed.read", roles: this.roles.parse(workspaceRole) });
      if (!authorized.ok) throw authorized.error;
    }
    return scope;
  }
}
