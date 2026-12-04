import { sealPreliminarySummaryEdition } from "../value-objects/preliminary-summary-edition";
import {
  preliminarySummarySourcesMatch,
  type PreliminarySummarySourceObservation,
} from "./preliminary-summary-source-check";

const edition = () => sealPreliminarySummaryEdition({
  schemaVersion: "preliminary-summary-edition-v1",
  tenantId: "tenant", workspaceId: "workspace", interestId: "interest",
  localDay: "2026-11-26", timezone: "Europe/Kyiv",
  periodStartedAt: "2026-11-25T22:00:00.000Z", periodEndedAt: "2026-11-26T22:00:00.000Z",
  reviewerId: "editor", reviewedAt: "2026-12-03T12:00:00.000Z",
  provenance: "editorially_prepared_preliminary", assessment: "not_jev_assessed",
  coverage: { status: "incomplete", disclosure: "Some sources unavailable." },
  title: "Daily review",
  claims: [{ text: "A source reports a change.", supportingLinks: [], citations: [{
    feedItemId: "feed", sourceItemId: "source", sourceBindingId: "binding",
    sourceRevisionSha256: "a".repeat(64), url: "https://example.com/article",
  }] }],
});

const observation = (): PreliminarySummarySourceObservation => ({
  tenantId: "tenant", workspaceId: "workspace", interestId: "interest",
  feedItemId: "feed", sourceItemId: "source", sourceBindingId: "binding",
  sourceTenantId: "tenant", sourceWorkspaceId: "workspace", sourceItemBindingId: "binding",
  sourceRevisionSha256: "a".repeat(64), canonicalUrl: "https://example.com/article",
  visibility: "visible", feedPublishedAt: "2026-11-25T22:00:00.000000Z",
});

describe("preliminary source observation", () => {
  it("accepts a complete scoped observation at the period start", () => {
    expect(preliminarySummarySourcesMatch(edition(), [observation()])).toBe(true);
    expect(preliminarySummarySourcesMatch(edition(), [{ ...observation(),
      feedPublishedAt: "2026-11-26T21:59:59.999999Z" }])).toBe(true);
  });

  it("fails closed on scope, identity, revision, URL or visibility changes", () => {
    const base = observation();
    for (const change of [
      { tenantId: "other" }, { workspaceId: "other" }, { interestId: "other" },
      { feedItemId: "other" }, { sourceItemId: "other" }, { sourceBindingId: "other" },
      { sourceTenantId: "other" }, { sourceWorkspaceId: "other" }, { sourceItemBindingId: "other" },
      { sourceRevisionSha256: "b".repeat(64) }, { canonicalUrl: "https://example.com/other" },
      { visibility: "hidden" as const },
    ]) expect(preliminarySummarySourcesMatch(edition(), [{ ...base, ...change }])).toBe(false);
    expect(preliminarySummarySourcesMatch(edition(), [])).toBe(false);
    expect(preliminarySummarySourcesMatch(edition(), [base, base])).toBe(false);
    expect(preliminarySummarySourcesMatch({ ...edition(), digest: "b".repeat(64) }, [base])).toBe(false);
  });

  it("allows reviewed context outside the assigned day without changing its address", () => {
    for (const feedPublishedAt of [
      "2026-11-25T21:59:59.999999Z", "2026-11-26T22:00:00.000000Z",
      "2026-11-26T22:00:00.000001Z", "2026-11-01T00:00:00.000000Z",
    ]) {
      expect(preliminarySummarySourcesMatch(edition(), [{ ...observation(), feedPublishedAt }])).toBe(true);
    }
  });

  it("still rejects malformed or imprecise storage timestamps", () => {
    for (const feedPublishedAt of [
      "2026-11-26T00:00:00.000Z",
      "2026-11-31T00:00:00.000000Z", "2026-11-26T22:00:00+00:00",
    ]) {
      expect(preliminarySummarySourcesMatch(edition(), [{ ...observation(), feedPublishedAt }])).toBe(false);
    }
  });

  it("rejects conflicting expected revisions for the same feed item", () => {
    const original = edition().edition;
    const claim = original.claims[0]!;
    const conflicting = sealPreliminarySummaryEdition({ ...original, claims: [claim, {
      ...claim, supportingLinks: [],
      citations: [{ ...claim.citations[0]!, sourceRevisionSha256: "b".repeat(64) }],
    }] });
    expect(preliminarySummarySourcesMatch(conflicting, [observation()])).toBe(false);
  });
});
