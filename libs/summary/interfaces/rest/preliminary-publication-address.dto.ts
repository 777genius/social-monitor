import { ApiProperty } from "@nestjs/swagger";

/** Minimal exact-day address. No interest inventory or editorial text. */
export class PreliminaryPublicationAddressDto {
  @ApiProperty()
  declare readonly interestId: string;

  @ApiProperty()
  declare readonly publicationId: string;

  @ApiProperty({ example: "2026-11-28" })
  declare readonly localDay: string;

  @ApiProperty()
  declare readonly timezone: string;

  @ApiProperty()
  declare readonly digest: string;
}
