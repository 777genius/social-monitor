import { Controller, Header, Headers, HttpCode, Param, Post, Query } from "@nestjs/common";
import { ApiBearerAuth, ApiHeader, ApiOkResponse, ApiOperation, ApiQuery, ApiTags } from "@nestjs/swagger";
import { UserWorkspaceRequestAuthorizer } from "@social-monitor/identity/interfaces/authorization/user-workspace-request.authorizer";
import { DomainError, requireTenantScope } from "@social-monitor/shared-kernel";

import { WithdrawPreliminaryPublicationUseCase } from "../../features/withdraw-preliminary-publication/withdraw-preliminary-publication.use-case";
import { PreliminaryPublicationWithdrawalResponseDto } from "./preliminary-publication-write.dto";

@ApiTags("reader-summaries")
@ApiBearerAuth()
@Controller("preliminary-publications")
export class PreliminaryPublicationWithdrawController {
  constructor(private readonly authorizer: UserWorkspaceRequestAuthorizer,
    private readonly withdrawal: WithdrawPreliminaryPublicationUseCase) {}

  @Post(":publicationId/withdraw")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "Withdraw a preliminary edition and erase its content; repeating the request is safe." })
  @ApiHeader({ name: "x-tenant-id", required: true })
  @ApiHeader({ name: "x-workspace-id", required: true })
  @ApiQuery({ name: "interestId", required: true, type: String })
  @ApiOkResponse({ type: PreliminaryPublicationWithdrawalResponseDto })
  async withdraw(@Headers("x-tenant-id") tenant: string | undefined,
    @Headers("x-workspace-id") workspace: string | undefined,
    @Headers("authorization") authorizationHeader: string | undefined,
    @Param("publicationId") publicationId: string,
    @Query("interestId") interestId: string | undefined): Promise<PreliminaryPublicationWithdrawalResponseDto> {
    const scope = requireTenantScope({ tenantIdHeader: tenant, workspaceIdHeader: workspace });
    const principal = await this.authorizer.authorize({ authorizationHeader, ...scope,
      operation: "preliminary_publications.withdraw" });
    if (principal.membershipSource !== "durable") {
      throw new DomainError("authorization.denied", "Preliminary withdrawal is not authorized");
    }
    const result = await this.withdrawal.execute({ actorId: principal.actorId,
      scope: { ...scope, interestId: interestId ?? "" }, publicationId });
    if (!result.ok) throw result.error;
    return result.value;
  }
}
