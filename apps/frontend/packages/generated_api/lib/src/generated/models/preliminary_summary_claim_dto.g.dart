// GENERATED CODE - DO NOT MODIFY BY HAND

part of 'preliminary_summary_claim_dto.dart';

// **************************************************************************
// JsonSerializableGenerator
// **************************************************************************

PreliminarySummaryClaimDto _$PreliminarySummaryClaimDtoFromJson(
  Map<String, dynamic> json,
) => PreliminarySummaryClaimDto(
  citations: (json['citations'] as List<dynamic>)
      .map(
        (e) =>
            PreliminarySummaryCitationDto.fromJson(e as Map<String, dynamic>),
      )
      .toList(),
  supportingLinks: (json['supportingLinks'] as List<dynamic>)
      .map(
        (e) => PreliminarySummarySupportingLinkDto.fromJson(
          e as Map<String, dynamic>,
        ),
      )
      .toList(),
  text: json['text'] as String,
);

Map<String, dynamic> _$PreliminarySummaryClaimDtoToJson(
  PreliminarySummaryClaimDto instance,
) => <String, dynamic>{
  'citations': instance.citations,
  'supportingLinks': instance.supportingLinks,
  'text': instance.text,
};
