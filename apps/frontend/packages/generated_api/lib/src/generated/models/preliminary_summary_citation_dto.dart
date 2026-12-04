// coverage:ignore-file
// GENERATED CODE - DO NOT MODIFY BY HAND
// ignore_for_file: type=lint, unused_import, invalid_annotation_target, unnecessary_import

import 'package:json_annotation/json_annotation.dart';

part 'preliminary_summary_citation_dto.g.dart';

@JsonSerializable()
class PreliminarySummaryCitationDto {
  const PreliminarySummaryCitationDto({
    required this.feedItemId,
    required this.sourceBindingId,
    required this.sourceItemId,
    required this.sourceRevisionSha256,
    required this.url,
  });

  factory PreliminarySummaryCitationDto.fromJson(Map<String, Object?> json) =>
      _$PreliminarySummaryCitationDtoFromJson(json);

  final String feedItemId;
  final String sourceBindingId;
  final String sourceItemId;
  final String sourceRevisionSha256;
  final String url;

  Map<String, Object?> toJson() => _$PreliminarySummaryCitationDtoToJson(this);
}
