import { ApiProperty } from "@nestjs/swagger";
import { Type } from "class-transformer";
import { ArrayMaxSize, ArrayMinSize, IsArray, IsString, MaxLength, ValidateNested } from "class-validator";

export class PreliminarySummaryCitationDto {
  @ApiProperty() @IsString() @MaxLength(256) declare feedItemId: string;
  @ApiProperty() @IsString() @MaxLength(256) declare sourceItemId: string;
  @ApiProperty() @IsString() @MaxLength(256) declare sourceBindingId: string;
  @ApiProperty() @IsString() @MaxLength(64) declare sourceRevisionSha256: string;
  @ApiProperty() @IsString() @MaxLength(2048) declare url: string;
}

export class PreliminarySummarySupportingLinkDto {
  @ApiProperty() @IsString() @MaxLength(200) declare label: string;
  @ApiProperty() @IsString() @MaxLength(2048) declare url: string;
}

export class PreliminarySummaryClaimDto {
  @ApiProperty() @IsString() @MaxLength(4000) declare text: string;
  @ApiProperty({ type: () => [PreliminarySummaryCitationDto] })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(20) @ValidateNested({ each: true })
  @Type(() => PreliminarySummaryCitationDto) declare citations: PreliminarySummaryCitationDto[];
  @ApiProperty({ type: () => [PreliminarySummarySupportingLinkDto] })
  @IsArray() @ArrayMaxSize(20) @ValidateNested({ each: true })
  @Type(() => PreliminarySummarySupportingLinkDto) declare supportingLinks: PreliminarySummarySupportingLinkDto[];
}

/** Scope and editor identity are taken from authenticated request context. */
export class PreliminarySummaryPreviewRequestDto {
  @ApiProperty() @IsString() @MaxLength(256) declare interestId: string;
  @ApiProperty() @IsString() @MaxLength(10) declare localDay: string;
  @ApiProperty() @IsString() @MaxLength(256) declare timezone: string;
  @ApiProperty() @IsString() @MaxLength(24) declare periodStartedAt: string;
  @ApiProperty() @IsString() @MaxLength(24) declare periodEndedAt: string;
  @ApiProperty() @IsString() @MaxLength(24) declare reviewedAt: string;
  @ApiProperty() @IsString() @MaxLength(2000) declare coverageDisclosure: string;
  @ApiProperty() @IsString() @MaxLength(500) declare title: string;
  @ApiProperty({ type: () => [PreliminarySummaryClaimDto] })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @ValidateNested({ each: true })
  @Type(() => PreliminarySummaryClaimDto) declare claims: PreliminarySummaryClaimDto[];
}

export class PreliminarySummaryPreviewEditionDto extends PreliminarySummaryPreviewRequestDto {
  @ApiProperty({ enum: ["preliminary-summary-edition-v1"] }) declare schemaVersion: "preliminary-summary-edition-v1";
  @ApiProperty() declare tenantId: string;
  @ApiProperty() declare workspaceId: string;
  @ApiProperty() declare reviewerId: string;
  @ApiProperty({ enum: ["editorially_prepared_preliminary"] })
  declare provenance: "editorially_prepared_preliminary";
  @ApiProperty({ enum: ["incomplete"] }) declare coverage: "incomplete";
  @ApiProperty({ enum: ["not_jev_assessed"] }) declare assessment: "not_jev_assessed";
}

export class PreliminarySummaryPreviewResponseDto {
  @ApiProperty({ enum: ["preliminary_preview"] }) declare kind: "preliminary_preview";
  @ApiProperty() declare digest: string;
  @ApiProperty({ type: () => PreliminarySummaryPreviewEditionDto }) declare edition: PreliminarySummaryPreviewEditionDto;
}
