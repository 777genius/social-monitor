import { Body, Controller, Header, Headers, HttpCode, Post } from "@nestjs/common";
import { ApiBearerAuth, ApiBody, ApiHeader, ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { UserWorkspaceRequestAuthorizer } from "@social-monitor/identity/interfaces/authorization/user-workspace-request.authorizer";
import { DomainError, requireTenantScope } from "@social-monitor/shared-kernel";

import { PreviewPreliminarySummaryUseCase } from "../../features/preview-preliminary-summary/preview-preliminary-summary.use-case";
import { preliminarySummaryEditionResponse } from "./preliminary-summary-edition.mapper";
import { preliminarySummaryEditionRequest } from "./preliminary-summary-edition.request-mapper";
import { PreliminarySummaryPreviewRequestDto, PreliminarySummaryPreviewResponseDto } from "./preliminary-summary-preview.dto";

@ApiTags("reader-summaries")
@ApiBearerAuth()
@Controller("preliminary-summary-previews")
export class PreliminarySummaryPreviewController {
  constructor(
    private readonly authorizer: UserWorkspaceRequestAuthorizer,
    private readonly preview: PreviewPreliminarySummaryUseCase,
  ) {}

  @Post()
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "Preview a preliminary edition; does not publish it." })
  @ApiHeader({ name: "x-tenant-id", required: true })
  @ApiHeader({ name: "x-workspace-id", required: true })
  @ApiBody({ type: PreliminarySummaryPreviewRequestDto })
  @ApiOkResponse({ type: PreliminarySummaryPreviewResponseDto })
  async create(
    @Headers("x-tenant-id") tenantHeader: string | undefined,
    @Headers("x-workspace-id") workspaceHeader: string | undefined,
    @Headers("authorization") authorizationHeader: string | undefined,
    @Body() body: PreliminarySummaryPreviewRequestDto,
  ): Promise<PreliminarySummaryPreviewResponseDto> {
    const scope = requireTenantScope({ tenantIdHeader: tenantHeader, workspaceIdHeader: workspaceHeader });
    const principal = await this.authorizer.authorize({
      authorizationHeader, ...scope, operation: "reader-summaries.read",
    });
    if (principal.membershipSource !== "durable") {
      throw new DomainError("authorization.denied", "Preliminary preview is not authorized");
    }
    const result = await this.preview.execute({ actorId: principal.actorId,
      edition: preliminarySummaryEditionRequest({ ...scope, reviewerId: principal.actorId, body }) });
    if (!result.ok) throw result.error;
    return { kind: result.value.kind, digest: result.value.digest,
      edition: preliminarySummaryEditionResponse(result.value.edition) };
  }
}
