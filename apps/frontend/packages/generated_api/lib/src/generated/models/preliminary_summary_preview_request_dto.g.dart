// GENERATED CODE - DO NOT MODIFY BY HAND

part of 'preliminary_summary_preview_request_dto.dart';

// **************************************************************************
// JsonSerializableGenerator
// **************************************************************************

PreliminarySummaryPreviewRequestDto
_$PreliminarySummaryPreviewRequestDtoFromJson(Map<String, dynamic> json) =>
    PreliminarySummaryPreviewRequestDto(
      claims: (json['claims'] as List<dynamic>)
          .map(
            (e) =>
                PreliminarySummaryClaimDto.fromJson(e as Map<String, dynamic>),
          )
          .toList(),
      coverageDisclosure: json['coverageDisclosure'] as String,
      interestId: json['interestId'] as String,
      localDay: json['localDay'] as String,
      periodEndedAt: json['periodEndedAt'] as String,
      periodStartedAt: json['periodStartedAt'] as String,
      reviewedAt: json['reviewedAt'] as String,
      timezone: json['timezone'] as String,
      title: json['title'] as String,
    );

Map<String, dynamic> _$PreliminarySummaryPreviewRequestDtoToJson(
  PreliminarySummaryPreviewRequestDto instance,
) => <String, dynamic>{
  'claims': instance.claims,
  'coverageDisclosure': instance.coverageDisclosure,
  'interestId': instance.interestId,
  'localDay': instance.localDay,
  'periodEndedAt': instance.periodEndedAt,
  'periodStartedAt': instance.periodStartedAt,
  'reviewedAt': instance.reviewedAt,
  'timezone': instance.timezone,
  'title': instance.title,
};
