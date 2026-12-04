// GENERATED CODE - DO NOT MODIFY BY HAND

part of 'preliminary_publication_receipt_dto.dart';

// **************************************************************************
// JsonSerializableGenerator
// **************************************************************************

PreliminaryPublicationReceiptDto _$PreliminaryPublicationReceiptDtoFromJson(
  Map<String, dynamic> json,
) => PreliminaryPublicationReceiptDto(
  editionDigest: json['editionDigest'] as String,
  provenance: PreliminaryPublicationReceiptDtoProvenanceProvenance.fromJson(
    json['provenance'] as String,
  ),
  publicationId: json['publicationId'] as String,
);

Map<String, dynamic> _$PreliminaryPublicationReceiptDtoToJson(
  PreliminaryPublicationReceiptDto instance,
) => <String, dynamic>{
  'editionDigest': instance.editionDigest,
  'provenance': instance.provenance,
  'publicationId': instance.publicationId,
};
