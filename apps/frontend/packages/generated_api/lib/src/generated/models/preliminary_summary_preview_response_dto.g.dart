// GENERATED CODE - DO NOT MODIFY BY HAND

part of 'preliminary_summary_preview_response_dto.dart';

// **************************************************************************
// JsonSerializableGenerator
// **************************************************************************

PreliminarySummaryPreviewResponseDto
_$PreliminarySummaryPreviewResponseDtoFromJson(Map<String, dynamic> json) =>
    PreliminarySummaryPreviewResponseDto(
      digest: json['digest'] as String,
      edition: PreliminarySummaryPreviewEditionDto.fromJson(
        json['edition'] as Map<String, dynamic>,
      ),
      kind: PreliminarySummaryPreviewResponseDtoKindKind.fromJson(
        json['kind'] as String,
      ),
    );

Map<String, dynamic> _$PreliminarySummaryPreviewResponseDtoToJson(
  PreliminarySummaryPreviewResponseDto instance,
) => <String, dynamic>{
  'digest': instance.digest,
  'edition': instance.edition,
  'kind': instance.kind,
};
