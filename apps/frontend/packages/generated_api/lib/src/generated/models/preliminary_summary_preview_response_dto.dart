// coverage:ignore-file
// GENERATED CODE - DO NOT MODIFY BY HAND
// ignore_for_file: type=lint, unused_import, invalid_annotation_target, unnecessary_import

import 'package:json_annotation/json_annotation.dart';

import 'preliminary_summary_preview_edition_dto.dart';
import 'preliminary_summary_preview_response_dto_kind_kind.dart';

part 'preliminary_summary_preview_response_dto.g.dart';

@JsonSerializable()
class PreliminarySummaryPreviewResponseDto {
  const PreliminarySummaryPreviewResponseDto({
    required this.digest,
    required this.edition,
    required this.kind,
  });

  factory PreliminarySummaryPreviewResponseDto.fromJson(
    Map<String, Object?> json,
  ) => _$PreliminarySummaryPreviewResponseDtoFromJson(json);

  final String digest;
  final PreliminarySummaryPreviewEditionDto edition;
  final PreliminarySummaryPreviewResponseDtoKindKind kind;

  Map<String, Object?> toJson() =>
      _$PreliminarySummaryPreviewResponseDtoToJson(this);
}
