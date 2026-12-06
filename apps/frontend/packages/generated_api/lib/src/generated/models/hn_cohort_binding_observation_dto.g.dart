// GENERATED CODE - DO NOT MODIFY BY HAND

part of 'hn_cohort_binding_observation_dto.dart';

// **************************************************************************
// JsonSerializableGenerator
// **************************************************************************

HnCohortBindingObservationDto _$HnCohortBindingObservationDtoFromJson(
  Map<String, dynamic> json,
) => HnCohortBindingObservationDto(
  configDigestEncoding:
      HnCohortBindingObservationDtoConfigDigestEncodingConfigDigestEncoding.fromJson(
        json['configDigestEncoding'] as String,
      ),
  configSha256: json['configSha256'] as String?,
  matchesExpectedConfig: json['matchesExpectedConfig'] as bool?,
  state: HnCohortBindingObservationDtoStateState.fromJson(
    json['state'] as String,
  ),
);

Map<String, dynamic> _$HnCohortBindingObservationDtoToJson(
  HnCohortBindingObservationDto instance,
) => <String, dynamic>{
  'configDigestEncoding': instance.configDigestEncoding,
  'configSha256': instance.configSha256,
  'matchesExpectedConfig': instance.matchesExpectedConfig,
  'state': instance.state,
};
