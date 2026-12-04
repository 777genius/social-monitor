// coverage:ignore-file
// GENERATED CODE - DO NOT MODIFY BY HAND
// ignore_for_file: type=lint, unused_import, invalid_annotation_target, unnecessary_import

import 'package:json_annotation/json_annotation.dart';

import 'preliminary_publication_receipt_dto_provenance_provenance.dart';

part 'preliminary_publication_receipt_dto.g.dart';

@JsonSerializable()
class PreliminaryPublicationReceiptDto {
  const PreliminaryPublicationReceiptDto({
    required this.editionDigest,
    required this.provenance,
    required this.publicationId,
  });

  factory PreliminaryPublicationReceiptDto.fromJson(
    Map<String, Object?> json,
  ) => _$PreliminaryPublicationReceiptDtoFromJson(json);

  final String editionDigest;
  final PreliminaryPublicationReceiptDtoProvenanceProvenance provenance;
  final String publicationId;

  Map<String, Object?> toJson() =>
      _$PreliminaryPublicationReceiptDtoToJson(this);
}
