import { Body, Controller, Header, Headers, HttpCode, Post } from "@nestjs/common";
import { ApiBearerAuth, ApiBody, ApiHeader, ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { UserWorkspaceRequestAuthorizer } from "@social-monitor/identity/interfaces/authorization/user-workspace-request.authorizer";
import { DomainError, requireTenantScope } from "@social-monitor/shared-kernel";

import { ReadPreliminarySourceReferencesUseCase } from "../../features/read-preliminary-source-references/read-preliminary-source-references.use-case";
import { PreliminarySourceReferencesRequestDto, PreliminarySourceReferencesResponseDto } from "./preliminary-source-references.dto";

@ApiTags("reader-summaries")
@ApiBearerAuth()
@Controller("preliminary-source-references")
export class PreliminarySourceReferencesController {
  constructor(private readonly authorizer: UserWorkspaceRequestAuthorizer,
    private readonly references: ReadPreliminarySourceReferencesUseCase) {}

  @Post()
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "Read current citation identities for review; does not preview or publish content." })
  @ApiHeader({ name: "x-tenant-id", required: true })
  @ApiHeader({ name: "x-workspace-id", required: true })
  @ApiBody({ type: PreliminarySourceReferencesRequestDto })
  @ApiOkResponse({ type: PreliminarySourceReferencesResponseDto })
  async read(@Headers("x-tenant-id") tenant: string | undefined,
    @Headers("x-workspace-id") workspace: string | undefined,
    @Headers("authorization") authorizationHeader: string | undefined,
    @Body() body: PreliminarySourceReferencesRequestDto): Promise<PreliminarySourceReferencesResponseDto> {
    const scope = requireTenantScope({ tenantIdHeader: tenant, workspaceIdHeader: workspace });
    const principal = await this.authorizer.authorize({ authorizationHeader, ...scope, operation: "reader-summaries.read" });
    if (principal.membershipSource !== "durable") {
      throw new DomainError("authorization.denied", "Preliminary source references are not authorized");
    }
    const result = await this.references.execute({ actorId: principal.actorId,
      scope: { ...scope, interestId: body.interestId }, feedItemIds: body.feedItemIds });
    if (!result.ok) throw result.error;
    return result.value;
  }
}
