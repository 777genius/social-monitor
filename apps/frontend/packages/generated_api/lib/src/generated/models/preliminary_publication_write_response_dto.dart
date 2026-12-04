// coverage:ignore-file
// GENERATED CODE - DO NOT MODIFY BY HAND
// ignore_for_file: type=lint, unused_import, invalid_annotation_target, unnecessary_import

import 'package:json_annotation/json_annotation.dart';

import 'preliminary_publication_receipt_dto.dart';
import 'preliminary_publication_write_response_dto_status_status.dart';

part 'preliminary_publication_write_response_dto.g.dart';

@JsonSerializable()
class PreliminaryPublicationWriteResponseDto {
  const PreliminaryPublicationWriteResponseDto({
    required this.status,
    this.receipt,
  });

  factory PreliminaryPublicationWriteResponseDto.fromJson(
    Map<String, Object?> json,
  ) => _$PreliminaryPublicationWriteResponseDtoFromJson(json);

  final PreliminaryPublicationReceiptDto? receipt;
  final PreliminaryPublicationWriteResponseDtoStatusStatus status;

  Map<String, Object?> toJson() =>
      _$PreliminaryPublicationWriteResponseDtoToJson(this);
}
