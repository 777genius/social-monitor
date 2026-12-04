// coverage:ignore-file
// GENERATED CODE - DO NOT MODIFY BY HAND
// ignore_for_file: type=lint, unused_import, invalid_annotation_target, unnecessary_import

import 'package:json_annotation/json_annotation.dart';

import 'preliminary_summary_claim_dto.dart';

part 'preliminary_publication_request_dto.g.dart';

@JsonSerializable()
class PreliminaryPublicationRequestDto {
  const PreliminaryPublicationRequestDto({
    required this.claims,
    required this.coverageDisclosure,
    required this.interestId,
    required this.localDay,
    required this.periodEndedAt,
    required this.periodStartedAt,
    required this.previewDigest,
    required this.reviewedAt,
    required this.timezone,
    required this.title,
  });

  factory PreliminaryPublicationRequestDto.fromJson(
    Map<String, Object?> json,
  ) => _$PreliminaryPublicationRequestDtoFromJson(json);

  final List<PreliminarySummaryClaimDto> claims;
  final String coverageDisclosure;
  final String interestId;
  final String localDay;
  final String periodEndedAt;
  final String periodStartedAt;
  final String previewDigest;
  final String reviewedAt;
  final String timezone;
  final String title;

  Map<String, Object?> toJson() =>
      _$PreliminaryPublicationRequestDtoToJson(this);
}
