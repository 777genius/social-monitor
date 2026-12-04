// GENERATED CODE - DO NOT MODIFY BY HAND

part of 'preliminary_summary_citation_dto.dart';

// **************************************************************************
// JsonSerializableGenerator
// **************************************************************************

PreliminarySummaryCitationDto _$PreliminarySummaryCitationDtoFromJson(
  Map<String, dynamic> json,
) => PreliminarySummaryCitationDto(
  feedItemId: json['feedItemId'] as String,
  sourceBindingId: json['sourceBindingId'] as String,
  sourceItemId: json['sourceItemId'] as String,
  sourceRevisionSha256: json['sourceRevisionSha256'] as String,
  url: json['url'] as String,
);

Map<String, dynamic> _$PreliminarySummaryCitationDtoToJson(
  PreliminarySummaryCitationDto instance,
) => <String, dynamic>{
  'feedItemId': instance.feedItemId,
  'sourceBindingId': instance.sourceBindingId,
  'sourceItemId': instance.sourceItemId,
  'sourceRevisionSha256': instance.sourceRevisionSha256,
  'url': instance.url,
};
