// GENERATED CODE - DO NOT MODIFY BY HAND

part of 'preliminary_publication_write_response_dto.dart';

// **************************************************************************
// JsonSerializableGenerator
// **************************************************************************

PreliminaryPublicationWriteResponseDto
_$PreliminaryPublicationWriteResponseDtoFromJson(Map<String, dynamic> json) =>
    PreliminaryPublicationWriteResponseDto(
      status: PreliminaryPublicationWriteResponseDtoStatusStatus.fromJson(
        json['status'] as String,
      ),
      receipt: json['receipt'] == null
          ? null
          : PreliminaryPublicationReceiptDto.fromJson(
              json['receipt'] as Map<String, dynamic>,
            ),
    );

Map<String, dynamic> _$PreliminaryPublicationWriteResponseDtoToJson(
  PreliminaryPublicationWriteResponseDto instance,
) => <String, dynamic>{'receipt': instance.receipt, 'status': instance.status};
