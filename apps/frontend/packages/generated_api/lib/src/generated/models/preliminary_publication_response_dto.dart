// coverage:ignore-file
// GENERATED CODE - DO NOT MODIFY BY HAND
// ignore_for_file: type=lint, unused_import, invalid_annotation_target, unnecessary_import

import 'package:json_annotation/json_annotation.dart';

import 'preliminary_publication_response_dto_kind_kind.dart';
import 'preliminary_summary_preview_edition_dto.dart';

part 'preliminary_publication_response_dto.g.dart';

@JsonSerializable()
class PreliminaryPublicationResponseDto {
  const PreliminaryPublicationResponseDto({
    required this.digest,
    required this.edition,
    required this.kind,
    required this.publicationId,
  });

  factory PreliminaryPublicationResponseDto.fromJson(
    Map<String, Object?> json,
  ) => _$PreliminaryPublicationResponseDtoFromJson(json);

  final String digest;
  final PreliminarySummaryPreviewEditionDto edition;
  final PreliminaryPublicationResponseDtoKindKind kind;
  final String publicationId;

  Map<String, Object?> toJson() =>
      _$PreliminaryPublicationResponseDtoToJson(this);
}
