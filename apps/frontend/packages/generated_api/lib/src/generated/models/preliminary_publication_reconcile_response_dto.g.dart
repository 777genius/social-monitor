// GENERATED CODE - DO NOT MODIFY BY HAND

part of 'preliminary_publication_reconcile_response_dto.dart';

// **************************************************************************
// JsonSerializableGenerator
// **************************************************************************

PreliminaryPublicationReconcileResponseDto
_$PreliminaryPublicationReconcileResponseDtoFromJson(
  Map<String, dynamic> json,
) => PreliminaryPublicationReconcileResponseDto(
  status: PreliminaryPublicationReconcileResponseDtoStatusStatus.fromJson(
    json['status'] as String,
  ),
  receipt: json['receipt'] == null
      ? null
      : PreliminaryPublicationReceiptDto.fromJson(
          json['receipt'] as Map<String, dynamic>,
        ),
);

Map<String, dynamic> _$PreliminaryPublicationReconcileResponseDtoToJson(
  PreliminaryPublicationReconcileResponseDto instance,
) => <String, dynamic>{'receipt': instance.receipt, 'status': instance.status};
