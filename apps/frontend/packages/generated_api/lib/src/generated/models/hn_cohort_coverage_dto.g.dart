// GENERATED CODE - DO NOT MODIFY BY HAND

part of 'hn_cohort_coverage_dto.dart';

// **************************************************************************
// JsonSerializableGenerator
// **************************************************************************

HnCohortCoverageDto _$HnCohortCoverageDtoFromJson(
  Map<String, dynamic> json,
) => HnCohortCoverageDto(
  feed: HnCohortCoverageDtoFeedFeed.fromJson(json['feed'] as String),
  outsideWorkspaceKeyCollisions:
      HnCohortCoverageDtoOutsideWorkspaceKeyCollisionsOutsideWorkspaceKeyCollisions.fromJson(
        json['outsideWorkspaceKeyCollisions'] as String,
      ),
  recoveryAuthorized:
      HnCohortCoverageDtoRecoveryAuthorizedRecoveryAuthorized.fromJson(
        json['recoveryAuthorized'] as bool,
      ),
  source: HnCohortCoverageDtoSourceSource.fromJson(json['source'] as String),
  visibleRowStatusIsBrowseEligibility:
      HnCohortCoverageDtoVisibleRowStatusIsBrowseEligibilityVisibleRowStatusIsBrowseEligibility.fromJson(
        json['visibleRowStatusIsBrowseEligibility'] as bool,
      ),
);

Map<String, dynamic> _$HnCohortCoverageDtoToJson(
  HnCohortCoverageDto instance,
) => <String, dynamic>{
  'feed': instance.feed,
  'outsideWorkspaceKeyCollisions': instance.outsideWorkspaceKeyCollisions,
  'recoveryAuthorized': instance.recoveryAuthorized,
  'source': instance.source,
  'visibleRowStatusIsBrowseEligibility':
      instance.visibleRowStatusIsBrowseEligibility,
};
