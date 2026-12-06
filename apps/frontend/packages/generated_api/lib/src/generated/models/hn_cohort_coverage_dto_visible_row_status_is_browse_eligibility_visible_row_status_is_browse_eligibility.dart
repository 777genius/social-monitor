// coverage:ignore-file
// GENERATED CODE - DO NOT MODIFY BY HAND
// ignore_for_file: type=lint, unused_import, invalid_annotation_target, unnecessary_import

import 'package:json_annotation/json_annotation.dart';

@JsonEnum()
enum HnCohortCoverageDtoVisibleRowStatusIsBrowseEligibilityVisibleRowStatusIsBrowseEligibility {
  /// The name has been replaced because it contains a keyword. Original name: `false`.
  @JsonValue(false)
  valueFalse(false),

  /// Default value for all unparsed values, allows backward compatibility when adding new values on the backend.
  $unknown(null);

  const HnCohortCoverageDtoVisibleRowStatusIsBrowseEligibilityVisibleRowStatusIsBrowseEligibility(
    this.json,
  );

  factory HnCohortCoverageDtoVisibleRowStatusIsBrowseEligibilityVisibleRowStatusIsBrowseEligibility.fromJson(
    bool json,
  ) => values.firstWhere((e) => e.json == json, orElse: () => $unknown);

  final bool? json;

  String toJson() => json?.toString() ?? 'null';

  @override
  String toString() => json?.toString() ?? super.toString();

  /// Returns all defined enum values excluding the $unknown value.
  static List<
    HnCohortCoverageDtoVisibleRowStatusIsBrowseEligibilityVisibleRowStatusIsBrowseEligibility
  >
  get $valuesDefined => values.where((value) => value != $unknown).toList();
}
