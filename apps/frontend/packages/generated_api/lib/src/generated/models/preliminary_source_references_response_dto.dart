// coverage:ignore-file
// GENERATED CODE - DO NOT MODIFY BY HAND
// ignore_for_file: type=lint, unused_import, invalid_annotation_target, unnecessary_import

import 'package:json_annotation/json_annotation.dart';

import 'preliminary_source_references_response_dto_kind_kind.dart';
import 'preliminary_summary_citation_dto.dart';

part 'preliminary_source_references_response_dto.g.dart';

@JsonSerializable()
class PreliminarySourceReferencesResponseDto {
  const PreliminarySourceReferencesResponseDto({
    required this.kind,
    required this.references,
  });

  factory PreliminarySourceReferencesResponseDto.fromJson(
    Map<String, Object?> json,
  ) => _$PreliminarySourceReferencesResponseDtoFromJson(json);

  final PreliminarySourceReferencesResponseDtoKindKind kind;
  final List<PreliminarySummaryCitationDto> references;

  Map<String, Object?> toJson() =>
      _$PreliminarySourceReferencesResponseDtoToJson(this);
}
