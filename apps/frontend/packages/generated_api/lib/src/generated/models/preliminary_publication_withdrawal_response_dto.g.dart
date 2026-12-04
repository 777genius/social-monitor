// GENERATED CODE - DO NOT MODIFY BY HAND

part of 'preliminary_publication_withdrawal_response_dto.dart';

// **************************************************************************
// JsonSerializableGenerator
// **************************************************************************

PreliminaryPublicationWithdrawalResponseDto
_$PreliminaryPublicationWithdrawalResponseDtoFromJson(
  Map<String, dynamic> json,
) => PreliminaryPublicationWithdrawalResponseDto(
  status: PreliminaryPublicationWithdrawalResponseDtoStatusStatus.fromJson(
    json['status'] as String,
  ),
  receipt: json['receipt'] == null
      ? null
      : PreliminaryPublicationReceiptDto.fromJson(
          json['receipt'] as Map<String, dynamic>,
        ),
);

Map<String, dynamic> _$PreliminaryPublicationWithdrawalResponseDtoToJson(
  PreliminaryPublicationWithdrawalResponseDto instance,
) => <String, dynamic>{'receipt': instance.receipt, 'status': instance.status};
