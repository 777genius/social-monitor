import { Body, Controller, Header, Headers, HttpCode, Post } from "@nestjs/common";
import { ApiBearerAuth, ApiBody, ApiHeader, ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { UserWorkspaceRequestAuthorizer } from "@social-monitor/identity/interfaces/authorization/user-workspace-request.authorizer";
import { DomainError, requireTenantScope } from "@social-monitor/shared-kernel";

import { PublishPreliminarySummaryUseCase } from "../../features/publish-preliminary-summary/publish-preliminary-summary.use-case";
import { ReconcilePreliminaryPublicationUseCase } from "../../features/publish-preliminary-summary/reconcile-preliminary-publication.use-case";
import { PreliminaryPublicationRequestDto, PreliminaryPublicationReconcileResponseDto, PreliminaryPublicationWriteResponseDto } from
  "./preliminary-publication-write.dto";
import { preliminarySummaryEditionRequest } from "./preliminary-summary-edition.request-mapper";

@ApiTags("reader-summaries")
@ApiBearerAuth()
@Controller("preliminary-publication-requests")
export class PreliminaryPublicationWriteController {
  constructor(private readonly authorizer: UserWorkspaceRequestAuthorizer,
    private readonly publish: PublishPreliminarySummaryUseCase,
    private readonly reconcilePublication: ReconcilePreliminaryPublicationUseCase) {}

  @Post()
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "Publish a reviewed preliminary edition, or report an unknown outcome." })
  @ApiHeader({ name: "x-tenant-id", required: true })
  @ApiHeader({ name: "x-workspace-id", required: true })
  @ApiHeader({ name: "idempotency-key", required: true })
  @ApiBody({ type: PreliminaryPublicationRequestDto })
  @ApiOkResponse({ type: PreliminaryPublicationWriteResponseDto })
  async create(@Headers("x-tenant-id") tenant: string | undefined, @Headers("x-workspace-id") workspace: string | undefined,
    @Headers("authorization") authorization: string | undefined, @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Body() body: PreliminaryPublicationRequestDto): Promise<PreliminaryPublicationWriteResponseDto> {
    const command = await this.command(tenant, workspace, authorization, idempotencyKey, body);
    const result = await this.publish.execute(command);
    if (!result.ok) throw result.error;
    return result.value;
  }

  @Post("reconcile")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "Reconcile an uncertain preliminary publication without retrying it." })
  @ApiHeader({ name: "x-tenant-id", required: true })
  @ApiHeader({ name: "x-workspace-id", required: true })
  @ApiHeader({ name: "idempotency-key", required: true })
  @ApiBody({ type: PreliminaryPublicationRequestDto })
  @ApiOkResponse({ type: PreliminaryPublicationReconcileResponseDto })
  async reconcile(@Headers("x-tenant-id") tenant: string | undefined, @Headers("x-workspace-id") workspace: string | undefined,
    @Headers("authorization") authorization: string | undefined, @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Body() body: PreliminaryPublicationRequestDto): Promise<PreliminaryPublicationReconcileResponseDto> {
    const command = await this.command(tenant, workspace, authorization, idempotencyKey, body);
    const result = await this.reconcilePublication.execute(command);
    if (!result.ok) throw result.error;
    return result.value;
  }

  private async command(tenant: string | undefined, workspace: string | undefined, authorizationHeader: string | undefined,
    idempotencyKey: string | undefined, body: PreliminaryPublicationRequestDto) {
    const scope = requireTenantScope({ tenantIdHeader: tenant, workspaceIdHeader: workspace });
    const principal = await this.authorizer.authorize({ authorizationHeader, ...scope, operation: "preliminary_publications.publish" });
    if (principal.membershipSource !== "durable") {
      throw new DomainError("authorization.denied", "Preliminary publication is not authorized");
    }
    return { actorId: principal.actorId, idempotencyKey: idempotencyKey ?? "", previewDigest: body.previewDigest,
      edition: preliminarySummaryEditionRequest({ ...scope, reviewerId: principal.actorId, body }) };
  }
}
