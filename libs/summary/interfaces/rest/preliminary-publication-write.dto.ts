import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { IsString, Matches } from "class-validator";

import { PreliminarySummaryPreviewRequestDto } from "./preliminary-summary-preview.dto";

export class PreliminaryPublicationRequestDto extends PreliminarySummaryPreviewRequestDto {
  @ApiProperty() @IsString() @Matches(/^[a-f0-9]{64}$/u) declare previewDigest: string;
}

export class PreliminaryPublicationReceiptDto {
  @ApiProperty() declare publicationId: string;
  @ApiProperty() declare editionDigest: string;
  @ApiProperty({ enum: ["editorially_prepared_preliminary"] }) declare provenance: "editorially_prepared_preliminary";
}

export class PreliminaryPublicationWriteResponseDto {
  @ApiProperty({ enum: ["published", "replayed", "withdrawn", "unknown"] }) declare status: "published" | "replayed" | "withdrawn" | "unknown";
  @ApiPropertyOptional({ type: () => PreliminaryPublicationReceiptDto }) declare receipt?: PreliminaryPublicationReceiptDto;
}

export class PreliminaryPublicationReconcileResponseDto {
  @ApiProperty({ enum: ["committed", "absent", "withdrawn", "unknown"] }) declare status: "committed" | "absent" | "withdrawn" | "unknown";
  @ApiPropertyOptional({ type: () => PreliminaryPublicationReceiptDto }) declare receipt?: PreliminaryPublicationReceiptDto;
}

export class PreliminaryPublicationWithdrawalResponseDto {
  @ApiProperty({ enum: ["withdrawn", "absent", "unknown"] }) declare status: "withdrawn" | "absent" | "unknown";
  @ApiPropertyOptional({ type: () => PreliminaryPublicationReceiptDto }) declare receipt?: PreliminaryPublicationReceiptDto;
}
