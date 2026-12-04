// coverage:ignore-file
// GENERATED CODE - DO NOT MODIFY BY HAND
// ignore_for_file: type=lint, unused_import, invalid_annotation_target, unnecessary_import

import 'package:json_annotation/json_annotation.dart';

import 'preliminary_summary_citation_dto.dart';
import 'preliminary_summary_supporting_link_dto.dart';

part 'preliminary_summary_claim_dto.g.dart';

@JsonSerializable()
class PreliminarySummaryClaimDto {
  const PreliminarySummaryClaimDto({
    required this.citations,
    required this.supportingLinks,
    required this.text,
  });

  factory PreliminarySummaryClaimDto.fromJson(Map<String, Object?> json) =>
      _$PreliminarySummaryClaimDtoFromJson(json);

  final List<PreliminarySummaryCitationDto> citations;
  final List<PreliminarySummarySupportingLinkDto> supportingLinks;
  final String text;

  Map<String, Object?> toJson() => _$PreliminarySummaryClaimDtoToJson(this);
}
