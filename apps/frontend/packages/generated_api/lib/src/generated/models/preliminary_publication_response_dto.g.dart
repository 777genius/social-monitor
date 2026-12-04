// GENERATED CODE - DO NOT MODIFY BY HAND

part of 'preliminary_publication_response_dto.dart';

// **************************************************************************
// JsonSerializableGenerator
// **************************************************************************

PreliminaryPublicationResponseDto _$PreliminaryPublicationResponseDtoFromJson(
  Map<String, dynamic> json,
) => PreliminaryPublicationResponseDto(
  digest: json['digest'] as String,
  edition: PreliminarySummaryPreviewEditionDto.fromJson(
    json['edition'] as Map<String, dynamic>,
  ),
  kind: PreliminaryPublicationResponseDtoKindKind.fromJson(
    json['kind'] as String,
  ),
  publicationId: json['publicationId'] as String,
);

Map<String, dynamic> _$PreliminaryPublicationResponseDtoToJson(
  PreliminaryPublicationResponseDto instance,
) => <String, dynamic>{
  'digest': instance.digest,
  'edition': instance.edition,
  'kind': instance.kind,
  'publicationId': instance.publicationId,
};
