// coverage:ignore-file
// GENERATED CODE - DO NOT MODIFY BY HAND
// ignore_for_file: type=lint, unused_import, invalid_annotation_target, unnecessary_import

import 'package:json_annotation/json_annotation.dart';

import 'hn_cohort_coverage_dto_feed_feed.dart';
import 'hn_cohort_coverage_dto_outside_workspace_key_collisions_outside_workspace_key_collisions.dart';
import 'hn_cohort_coverage_dto_recovery_authorized_recovery_authorized.dart';
import 'hn_cohort_coverage_dto_source_source.dart';
import 'hn_cohort_coverage_dto_visible_row_status_is_browse_eligibility_visible_row_status_is_browse_eligibility.dart';

part 'hn_cohort_coverage_dto.g.dart';

@JsonSerializable()
class HnCohortCoverageDto {
  const HnCohortCoverageDto({
    required this.feed,
    required this.outsideWorkspaceKeyCollisions,
    required this.recoveryAuthorized,
    required this.source,
    required this.visibleRowStatusIsBrowseEligibility,
  });

  factory HnCohortCoverageDto.fromJson(Map<String, Object?> json) =>
      _$HnCohortCoverageDtoFromJson(json);

  final HnCohortCoverageDtoFeedFeed feed;
  final HnCohortCoverageDtoOutsideWorkspaceKeyCollisionsOutsideWorkspaceKeyCollisions
  outsideWorkspaceKeyCollisions;
  final HnCohortCoverageDtoRecoveryAuthorizedRecoveryAuthorized
  recoveryAuthorized;
  final HnCohortCoverageDtoSourceSource source;
  final HnCohortCoverageDtoVisibleRowStatusIsBrowseEligibilityVisibleRowStatusIsBrowseEligibility
  visibleRowStatusIsBrowseEligibility;

  Map<String, Object?> toJson() => _$HnCohortCoverageDtoToJson(this);
}
