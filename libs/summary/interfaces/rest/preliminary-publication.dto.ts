import { ApiProperty } from "@nestjs/swagger";

import { PreliminarySummaryPreviewEditionDto } from "./preliminary-summary-preview.dto";

export class PreliminaryPublicationResponseDto {
  @ApiProperty({ enum: ["published_preliminary"] }) declare kind: "published_preliminary";
  @ApiProperty() declare publicationId: string;
  @ApiProperty() declare digest: string;
  @ApiProperty({ type: () => PreliminarySummaryPreviewEditionDto }) declare edition: PreliminarySummaryPreviewEditionDto;
}
