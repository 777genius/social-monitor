import { ApiProperty } from "@nestjs/swagger";
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsUUID } from "class-validator";

import { PreliminarySummaryCitationDto } from "./preliminary-summary-preview.dto";

export class PreliminarySourceReferencesRequestDto {
  @ApiProperty({ format: "uuid" }) @IsUUID() declare interestId: string;
  @ApiProperty({ type: [String], minItems: 1, maxItems: 100, uniqueItems: true })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @ArrayUnique() @IsUUID(undefined, { each: true })
  declare feedItemIds: string[];
}

export class PreliminarySourceReferencesResponseDto {
  @ApiProperty({ enum: ["preliminary_source_references"] })
  declare kind: "preliminary_source_references";
  @ApiProperty({ type: () => [PreliminarySummaryCitationDto] })
  declare references: readonly PreliminarySummaryCitationDto[];
}
