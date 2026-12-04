// coverage:ignore-file
// GENERATED CODE - DO NOT MODIFY BY HAND
// ignore_for_file: type=lint, unused_import, invalid_annotation_target, unnecessary_import

import 'package:json_annotation/json_annotation.dart';

@JsonEnum()
enum PreliminarySummaryPreviewEditionDtoProvenanceProvenance {
  @JsonValue('editorially_prepared_preliminary')
  editoriallyPreparedPreliminary('editorially_prepared_preliminary'),

  /// Default value for all unparsed values, allows backward compatibility when adding new values on the backend.
  $unknown(null);

  const PreliminarySummaryPreviewEditionDtoProvenanceProvenance(this.json);

  factory PreliminarySummaryPreviewEditionDtoProvenanceProvenance.fromJson(
    String json,
  ) => values.firstWhere((e) => e.json == json, orElse: () => $unknown);

  final String? json;

  String toJson() => json ?? 'null';

  @override
  String toString() => json ?? super.toString();

  /// Returns all defined enum values excluding the $unknown value.
  static List<PreliminarySummaryPreviewEditionDtoProvenanceProvenance>
  get $valuesDefined => values.where((value) => value != $unknown).toList();
}
