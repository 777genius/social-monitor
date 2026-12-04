import { Controller, Get, Header, Headers, NotFoundException, Query } from "@nestjs/common";
import { ApiBearerAuth, ApiHeader, ApiOkResponse, ApiOperation, ApiQuery, ApiTags } from "@nestjs/swagger";
import { UserWorkspaceRequestAuthorizer } from "@social-monitor/identity/interfaces/authorization/user-workspace-request.authorizer";
import { DomainError, requireTenantScope } from "@social-monitor/shared-kernel";

import { ReadPreliminaryPublicationDayUseCase } from "../../features/read-preliminary-publication/read-preliminary-publication-day.use-case";
import { PreliminaryPublicationResponseDto } from "./preliminary-publication.dto";
import { preliminarySummaryEditionResponse } from "./preliminary-summary-edition.mapper";

@ApiTags("reader-summaries")
@ApiBearerAuth()
@Controller("preliminary-publication-days")
export class PreliminaryPublicationDayController {
  constructor(private readonly authorizer: UserWorkspaceRequestAuthorizer,
    private readonly readDay: ReadPreliminaryPublicationDayUseCase) {}

  @Get()
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "Read a published preliminary editorial edition for an exact local day." })
  @ApiHeader({ name: "x-tenant-id", required: true })
  @ApiHeader({ name: "x-workspace-id", required: true })
  @ApiQuery({ name: "interestId", required: true, type: String })
  @ApiQuery({ name: "localDay", required: true, type: String })
  @ApiQuery({ name: "timezone", required: true, type: String })
  @ApiOkResponse({ type: PreliminaryPublicationResponseDto })
  async read(@Headers("x-tenant-id") tenantHeader: string | undefined,
    @Headers("x-workspace-id") workspaceHeader: string | undefined,
    @Headers("authorization") authorizationHeader: string | undefined,
    @Query("interestId") interestId: string | undefined, @Query("localDay") localDay: string | undefined,
    @Query("timezone") timezone: string | undefined): Promise<PreliminaryPublicationResponseDto> {
    const scope = requireTenantScope({ tenantIdHeader: tenantHeader, workspaceIdHeader: workspaceHeader });
    const principal = await this.authorizer.authorize({ authorizationHeader, ...scope, operation: "reader-summaries.read" });
    if (principal.membershipSource !== "durable") {
      throw new DomainError("authorization.denied", "Preliminary publication is not authorized");
    }
    const result = await this.readDay.execute({ actorId: principal.actorId, scope: { ...scope, interestId: interestId ?? "" },
      localDay: localDay ?? "", timezone: timezone ?? "" });
    if (!result.ok) throw result.error;
    if (result.value === null) throw new NotFoundException("Preliminary publication not found");
    return { kind: result.value.kind, publicationId: result.value.publicationId, digest: result.value.digest,
      edition: preliminarySummaryEditionResponse(result.value.edition) };
  }
}
