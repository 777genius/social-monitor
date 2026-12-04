// coverage:ignore-file
// GENERATED CODE - DO NOT MODIFY BY HAND
// ignore_for_file: type=lint, unused_import, invalid_annotation_target, unnecessary_import

import 'package:json_annotation/json_annotation.dart';

import 'preliminary_publication_receipt_dto.dart';
import 'preliminary_publication_reconcile_response_dto_status_status.dart';

part 'preliminary_publication_reconcile_response_dto.g.dart';

@JsonSerializable()
class PreliminaryPublicationReconcileResponseDto {
  const PreliminaryPublicationReconcileResponseDto({
    required this.status,
    this.receipt,
  });

  factory PreliminaryPublicationReconcileResponseDto.fromJson(
    Map<String, Object?> json,
  ) => _$PreliminaryPublicationReconcileResponseDtoFromJson(json);

  final PreliminaryPublicationReceiptDto? receipt;
  final PreliminaryPublicationReconcileResponseDtoStatusStatus status;

  Map<String, Object?> toJson() =>
      _$PreliminaryPublicationReconcileResponseDtoToJson(this);
}
