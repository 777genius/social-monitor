// coverage:ignore-file
// GENERATED CODE - DO NOT MODIFY BY HAND
// ignore_for_file: type=lint, unused_import, invalid_annotation_target, unnecessary_import

import 'package:json_annotation/json_annotation.dart';

part 'preliminary_summary_supporting_link_dto.g.dart';

@JsonSerializable()
class PreliminarySummarySupportingLinkDto {
  const PreliminarySummarySupportingLinkDto({
    required this.label,
    required this.url,
  });

  factory PreliminarySummarySupportingLinkDto.fromJson(
    Map<String, Object?> json,
  ) => _$PreliminarySummarySupportingLinkDtoFromJson(json);

  final String label;
  final String url;

  Map<String, Object?> toJson() =>
      _$PreliminarySummarySupportingLinkDtoToJson(this);
}
