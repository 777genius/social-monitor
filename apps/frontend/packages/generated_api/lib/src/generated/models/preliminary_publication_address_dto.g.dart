// GENERATED CODE - DO NOT MODIFY BY HAND

part of 'preliminary_publication_address_dto.dart';

// **************************************************************************
// JsonSerializableGenerator
// **************************************************************************

PreliminaryPublicationAddressDto _$PreliminaryPublicationAddressDtoFromJson(
  Map<String, dynamic> json,
) => PreliminaryPublicationAddressDto(
  digest: json['digest'] as String,
  interestId: json['interestId'] as String,
  localDay: json['localDay'] as String,
  publicationId: json['publicationId'] as String,
  timezone: json['timezone'] as String,
);

Map<String, dynamic> _$PreliminaryPublicationAddressDtoToJson(
  PreliminaryPublicationAddressDto instance,
) => <String, dynamic>{
  'digest': instance.digest,
  'interestId': instance.interestId,
  'localDay': instance.localDay,
  'publicationId': instance.publicationId,
  'timezone': instance.timezone,
};
