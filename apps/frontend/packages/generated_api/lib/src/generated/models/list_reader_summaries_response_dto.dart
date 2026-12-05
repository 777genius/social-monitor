// coverage:ignore-file
// GENERATED CODE - DO NOT MODIFY BY HAND
// ignore_for_file: type=lint, unused_import, invalid_annotation_target, unnecessary_import

import 'package:json_annotation/json_annotation.dart';

import 'preliminary_publication_address_dto.dart';
import 'reader_summary_artifact_response_dto.dart';

part 'list_reader_summaries_response_dto.g.dart';

@JsonSerializable()
class ListReaderSummariesResponseDto {
  const ListReaderSummariesResponseDto({
    required this.items,
    this.nextCursor,
    this.preliminaryPublications,
  });

  factory ListReaderSummariesResponseDto.fromJson(Map<String, Object?> json) =>
      _$ListReaderSummariesResponseDtoFromJson(json);

  final List<ReaderSummaryArtifactResponseDto> items;
  final String? nextCursor;

  /// Exact-day published preliminary addresses, only when preliminaryLocalDay and explicit timezone are supplied with durable user authorization. Denied or unavailable native reads fail closed.
  final List<PreliminaryPublicationAddressDto>? preliminaryPublications;

  Map<String, Object?> toJson() => _$ListReaderSummariesResponseDtoToJson(this);
}
