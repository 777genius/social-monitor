// GENERATED CODE - DO NOT MODIFY BY HAND

part of 'preliminary_source_references_request_dto.dart';

// **************************************************************************
// JsonSerializableGenerator
// **************************************************************************

PreliminarySourceReferencesRequestDto
_$PreliminarySourceReferencesRequestDtoFromJson(Map<String, dynamic> json) =>
    PreliminarySourceReferencesRequestDto(
      feedItemIds: (json['feedItemIds'] as List<dynamic>)
          .map((e) => e as String)
          .toList(),
      interestId: json['interestId'] as String,
    );

Map<String, dynamic> _$PreliminarySourceReferencesRequestDtoToJson(
  PreliminarySourceReferencesRequestDto instance,
) => <String, dynamic>{
  'feedItemIds': instance.feedItemIds,
  'interestId': instance.interestId,
};
