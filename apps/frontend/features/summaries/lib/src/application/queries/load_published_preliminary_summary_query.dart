import '../../domain/value_objects/preliminary_summary_address.dart';

final class LoadPublishedPreliminarySummaryQuery {
  const LoadPublishedPreliminarySummaryQuery({
    required this.address,
    this.publicationId,
  });

  final PreliminarySummaryAddress address;
  final String? publicationId;

  bool get isValid {
    final id = publicationId;
    return address.isValid &&
        (id == null || RegExp(r'^[A-Za-z0-9_-]{1,256}$').hasMatch(id));
  }

  @override
  bool operator ==(Object other) =>
      other is LoadPublishedPreliminarySummaryQuery &&
      other.address == address &&
      other.publicationId == publicationId;

  @override
  int get hashCode => Object.hash(address, publicationId);
}
