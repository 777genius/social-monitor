// coverage:ignore-file
// GENERATED CODE - DO NOT MODIFY BY HAND
// ignore_for_file: type=lint, unused_import, invalid_annotation_target, unnecessary_import

import 'package:json_annotation/json_annotation.dart';

@JsonEnum()
enum HnCohortBindingObservationDtoConfigDigestEncodingConfigDigestEncoding {
  /// Incorrect name has been replaced. Original name: `postgres-jsonb-text.v1`.
  @JsonValue('postgres-jsonb-text.v1')
  undefined0('postgres-jsonb-text.v1'),

  /// Default value for all unparsed values, allows backward compatibility when adding new values on the backend.
  $unknown(null);

  const HnCohortBindingObservationDtoConfigDigestEncodingConfigDigestEncoding(
    this.json,
  );

  factory HnCohortBindingObservationDtoConfigDigestEncodingConfigDigestEncoding.fromJson(
    String json,
  ) => values.firstWhere((e) => e.json == json, orElse: () => $unknown);

  final String? json;

  String toJson() => json ?? 'null';

  @override
  String toString() => json ?? super.toString();

  /// Returns all defined enum values excluding the $unknown value.
  static List<
    HnCohortBindingObservationDtoConfigDigestEncodingConfigDigestEncoding
  >
  get $valuesDefined => values.where((value) => value != $unknown).toList();
}
