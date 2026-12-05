// coverage:ignore-file
// GENERATED CODE - DO NOT MODIFY BY HAND
// ignore_for_file: type=lint, unused_import, invalid_annotation_target, unnecessary_import

import 'package:json_annotation/json_annotation.dart';

part 'preliminary_publication_address_dto.g.dart';

@JsonSerializable()
class PreliminaryPublicationAddressDto {
  const PreliminaryPublicationAddressDto({
    required this.digest,
    required this.interestId,
    required this.localDay,
    required this.publicationId,
    required this.timezone,
  });

  factory PreliminaryPublicationAddressDto.fromJson(
    Map<String, Object?> json,
  ) => _$PreliminaryPublicationAddressDtoFromJson(json);

  final String digest;
  final String interestId;
  final String localDay;
  final String publicationId;
  final String timezone;

  Map<String, Object?> toJson() =>
      _$PreliminaryPublicationAddressDtoToJson(this);
}
