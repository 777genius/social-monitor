// GENERATED CODE - DO NOT MODIFY BY HAND

part of 'preliminary_source_references_response_dto.dart';

// **************************************************************************
// JsonSerializableGenerator
// **************************************************************************

PreliminarySourceReferencesResponseDto
_$PreliminarySourceReferencesResponseDtoFromJson(Map<String, dynamic> json) =>
    PreliminarySourceReferencesResponseDto(
      kind: PreliminarySourceReferencesResponseDtoKindKind.fromJson(
        json['kind'] as String,
      ),
      references: (json['references'] as List<dynamic>)
          .map(
            (e) => PreliminarySummaryCitationDto.fromJson(
              e as Map<String, dynamic>,
            ),
          )
          .toList(),
    );

Map<String, dynamic> _$PreliminarySourceReferencesResponseDtoToJson(
  PreliminarySourceReferencesResponseDto instance,
) => <String, dynamic>{
  'kind': instance.kind,
  'references': instance.references,
};
