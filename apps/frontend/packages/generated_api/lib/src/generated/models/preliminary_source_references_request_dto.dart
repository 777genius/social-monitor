// coverage:ignore-file
// GENERATED CODE - DO NOT MODIFY BY HAND
// ignore_for_file: type=lint, unused_import, invalid_annotation_target, unnecessary_import

import 'package:json_annotation/json_annotation.dart';

part 'preliminary_source_references_request_dto.g.dart';

@JsonSerializable()
class PreliminarySourceReferencesRequestDto {
  const PreliminarySourceReferencesRequestDto({
    required this.feedItemIds,
    required this.interestId,
  });

  factory PreliminarySourceReferencesRequestDto.fromJson(
    Map<String, Object?> json,
  ) => _$PreliminarySourceReferencesRequestDtoFromJson(json);

  final List<String> feedItemIds;
  final String interestId;

  Map<String, Object?> toJson() =>
      _$PreliminarySourceReferencesRequestDtoToJson(this);
}
