import {
  sealPreliminarySummaryEdition,
  type PreliminarySummaryEdition,
} from "./preliminary-summary-edition";

const fixture = (): PreliminarySummaryEdition => ({
  schemaVersion: "preliminary-summary-edition-v1",
  tenantId: "tenant-a", workspaceId: "workspace-a", interestId: "interest-a",
  localDay: "2026-11-26", timezone: "Europe/Kyiv",
  periodStartedAt: "2026-11-25T22:00:00.000Z",
  periodEndedAt: "2026-11-26T22:00:00.000Z",
  reviewerId: "reviewer-a", reviewedAt: "2026-12-03T12:00:00.000Z",
  provenance: "editorially_prepared_preliminary", assessment: "not_jev_assessed",
  coverage: { status: "incomplete", disclosure: "Some sources were unavailable." },
  title: "Daily review",
  claims: [{ text: "A source describes a change.", citations: [{
    feedItemId: "feed-a", sourceItemId: "source-a", sourceBindingId: "binding-a",
    sourceRevisionSha256: "a".repeat(64), url: "https://example.com/article",
  }], supportingLinks: [{ label: "Original announcement", url: "https://example.com/announcement" }] }],
});

describe("preliminary summary edition seal", () => {
  it("binds scope, period, text, coverage, review and every citation field", () => {
    const original = fixture();
    const sealed = sealPreliminarySummaryEdition(original);
    const citation = original.claims[0]!.citations[0]!;
    const changedCitation = (changes: Partial<typeof citation>): PreliminarySummaryEdition => ({
      ...original, claims: [{ ...original.claims[0]!, citations: [{ ...citation, ...changes }] }],
    });
    const changes: PreliminarySummaryEdition[] = [
      { ...original, tenantId: "tenant-b" },
      { ...original, workspaceId: "workspace-b" },
      { ...original, interestId: "interest-b" },
      { ...original, reviewerId: "reviewer-b" },
      { ...original, reviewedAt: "2026-12-03T12:00:01.000Z" },
      { ...original, title: "Different title" },
      { ...original, coverage: { ...original.coverage, disclosure: "Different gap." } },
      { ...original, claims: [{ ...original.claims[0]!, text: "Different claim." }] },
      changedCitation({ feedItemId: "feed-b" }),
      changedCitation({ sourceItemId: "source-b" }),
      changedCitation({ sourceBindingId: "binding-b" }),
      changedCitation({ sourceRevisionSha256: "b".repeat(64) }),
      changedCitation({ url: "https://example.com/other" }),
      { ...original, claims: [{ ...original.claims[0]!, supportingLinks: [
        { label: "More context", url: "https://example.com/announcement" },
      ] }] },
      { ...original, claims: [{ ...original.claims[0]!, supportingLinks: [
        { label: "Original announcement", url: "https://example.com/another" },
      ] }] },
      { ...original, localDay: "2026-11-27", periodStartedAt: original.periodEndedAt,
        periodEndedAt: "2026-11-27T22:00:00.000Z" },
    ];
    for (const change of changes) {
      expect(sealPreliminarySummaryEdition(change).digest).not.toBe(sealed.digest);
    }
    expect(sealPreliminarySummaryEdition(fixture()).digest).toBe(sealed.digest);
    expect(Object.isFrozen(sealed.edition.claims[0]!.citations[0])).toBe(true);
  });

  it("validates actual local-day boundaries including a daylight-saving transition", () => {
    const original = fixture();
    expect(() => sealPreliminarySummaryEdition({ ...original,
      localDay: "2026-10-25", periodStartedAt: "2026-10-24T21:00:00.000Z",
      periodEndedAt: "2026-10-25T22:00:00.000Z",
    })).not.toThrow();
    expect(() => sealPreliminarySummaryEdition({ ...original,
      periodEndedAt: "2026-11-27T00:00:00.000Z",
    })).toThrow();
    expect(() => sealPreliminarySummaryEdition({ ...original, localDay: "2026-11-27" })).toThrow();
  });

  it("rejects missing provenance, uncited claims, unsafe URLs, and extra fields", () => {
    const original = fixture();
    const claim = original.claims[0]!;
    const citation = claim.citations[0]!;
    const cases: unknown[] = [
      { ...original, provenance: "generated" },
      { ...original, provenance: "human_reviewed_preliminary" },
      { ...original, assessment: "jev_assessed" },
      { ...original, coverage: { status: "complete", disclosure: "None" } },
      { ...original, claims: [{ ...claim, citations: [] }] },
      { ...original, claims: [{ ...claim, citations: [{ ...citation, url: "https://127.0.0.1/" }] }] },
      { ...original, claims: [{ ...claim, citations: [{ ...citation, sourceRevisionSha256: "bad" }] }] },
      { ...original, claims: [{ ...claim, citations: [citation, citation] }] },
      { ...original, claims: [{ ...claim, supportingLinks: [{ label: "Test", url: "http://example.com/" }] }] },
      { ...original, claims: [{ ...claim, supportingLinks: [claim.supportingLinks[0], claim.supportingLinks[0]] }] },
      { ...original, unexpected: "not bound by contract" },
    ];
    for (const candidate of cases) {
      expect(() => sealPreliminarySummaryEdition(candidate as PreliminarySummaryEdition)).toThrow();
    }
  });
});
