import { validateOutboundUrl } from "@social-monitor/shared-kernel";

import {
  assertReaderSummaryWeeklyDenseArray,
  assertReaderSummaryWeeklyExactObject,
  canonicalizeReaderSummaryWeeklyJson,
  deepFreezeReaderSummaryWeekly,
} from "./reader-summary-weekly-canonical-json";
import {
  exactReaderSummaryWeeklyIdentity,
  exactReaderSummaryWeeklySha256,
  exactReaderSummaryWeeklyUtcDay,
  exactReaderSummaryWeeklyUtcTimestamp,
} from "./reader-summary-weekly-exact-values";
import { defaultReaderSummaryPeriodForCadence } from "./reader-summary-period";

/** A review input, not an authorization, current-source proof or publication. */
export type PreliminarySummaryEdition = Readonly<{
  schemaVersion: "preliminary-summary-edition-v1";
  tenantId: string;
  workspaceId: string;
  interestId: string;
  localDay: string;
  timezone: string;
  periodStartedAt: string;
  periodEndedAt: string;
  reviewerId: string;
  reviewedAt: string;
  provenance: "editorially_prepared_preliminary";
  assessment: "not_jev_assessed";
  coverage: Readonly<{ status: "incomplete"; disclosure: string }>;
  title: string;
  claims: readonly PreliminarySummaryClaim[];
}>;

export type PreliminarySummaryClaim = Readonly<{
  text: string;
  citations: readonly PreliminarySummaryCitation[];
  supportingLinks: readonly PreliminarySummarySupportingLink[];
}>;

/** Additional editorial links are not asserted to be captured feed sources. */
export type PreliminarySummarySupportingLink = Readonly<{
  label: string;
  url: string;
}>;

export type PreliminarySummaryCitation = Readonly<{
  feedItemId: string;
  sourceItemId: string;
  sourceBindingId: string;
  sourceRevisionSha256: string;
  url: string;
}>;

export type SealedPreliminarySummaryEdition = Readonly<{
  edition: PreliminarySummaryEdition;
  digest: string;
}>;

/** Binds the entire reviewed edition. The result alone never permits publication. */
export const sealPreliminarySummaryEdition = (
  input: PreliminarySummaryEdition,
): SealedPreliminarySummaryEdition => {
  assertReaderSummaryWeeklyExactObject(input, [
    "schemaVersion", "tenantId", "workspaceId", "interestId", "localDay",
    "timezone", "periodStartedAt", "periodEndedAt", "reviewerId", "reviewedAt",
    "provenance", "assessment", "coverage", "title", "claims",
  ], "preliminary edition");
  if (input.schemaVersion !== "preliminary-summary-edition-v1" ||
      input.provenance !== "editorially_prepared_preliminary" ||
      input.assessment !== "not_jev_assessed") {
    throw new Error("Preliminary summary provenance is invalid");
  }
  for (const field of ["tenantId", "workspaceId", "interestId", "reviewerId"] as const) {
    exactReaderSummaryWeeklyIdentity(input[field], field);
  }
  exactReaderSummaryWeeklyUtcDay(input.localDay);
  const startedAt = exactReaderSummaryWeeklyUtcTimestamp(input.periodStartedAt, "period start");
  const endedAt = exactReaderSummaryWeeklyUtcTimestamp(input.periodEndedAt, "period end");
  exactReaderSummaryWeeklyUtcTimestamp(input.reviewedAt, "review time");
  exactReaderSummaryWeeklyIdentity(input.timezone, "timezone");
  const period = defaultReaderSummaryPeriodForCadence({
    cadence: "daily", now: new Date(startedAt), timezone: input.timezone,
  });
  const localDay = new Intl.DateTimeFormat("en-CA", {
    timeZone: input.timezone, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(startedAt));
  const part = (type: Intl.DateTimeFormatPartTypes): string =>
    localDay.find((entry) => entry.type === type)?.value ?? "";
  if (period.startedAt.toISOString() !== startedAt ||
      period.endedAt.toISOString() !== endedAt ||
      `${part("year")}-${part("month")}-${part("day")}` !== input.localDay) {
    throw new Error("Preliminary summary period does not match its local day");
  }
  assertReaderSummaryWeeklyExactObject(input.coverage, ["status", "disclosure"], "coverage");
  if (input.coverage.status !== "incomplete") {
    throw new Error("Preliminary summary coverage must be incomplete");
  }
  text(input.coverage.disclosure, "coverage disclosure", 2_000);
  text(input.title, "title", 500);
  assertReaderSummaryWeeklyDenseArray(input.claims, "claims", 100);
  if (input.claims.length === 0) throw new Error("Preliminary summary needs claims");
  for (const claim of input.claims) validateClaim(claim);

  // Clone from canonical bytes so later caller mutations cannot alter the seal.
  const canonical = canonicalizeReaderSummaryWeeklyJson(input, "preliminary edition");
  const edition = deepFreezeReaderSummaryWeekly(
    JSON.parse(canonical.json) as PreliminarySummaryEdition,
  );
  return Object.freeze({ edition, digest: canonical.sha256 });
};

const validateClaim = (claim: PreliminarySummaryClaim): void => {
  assertReaderSummaryWeeklyExactObject(claim, ["text", "citations", "supportingLinks"], "claim");
  text(claim.text, "claim text", 4_000);
  assertReaderSummaryWeeklyDenseArray(claim.citations, "citations", 20);
  if (claim.citations.length === 0) throw new Error("Preliminary claim needs citations");
  const identities = new Set<string>();
  for (const citation of claim.citations) {
    assertReaderSummaryWeeklyExactObject(citation, [
      "feedItemId", "sourceItemId", "sourceBindingId", "sourceRevisionSha256", "url",
    ], "citation");
    for (const field of ["feedItemId", "sourceItemId", "sourceBindingId"] as const) {
      exactReaderSummaryWeeklyIdentity(citation[field], field);
    }
    exactReaderSummaryWeeklySha256(citation.sourceRevisionSha256, "source revision");
    validateLink(citation.url);
    const identity = JSON.stringify([citation.feedItemId, citation.sourceItemId, citation.sourceBindingId]);
    if (identities.has(identity)) throw new Error("Duplicate citation in claim");
    identities.add(identity);
  }
  assertReaderSummaryWeeklyDenseArray(claim.supportingLinks, "supporting links", 20);
  const links = new Set<string>();
  for (const link of claim.supportingLinks) {
    assertReaderSummaryWeeklyExactObject(link, ["label", "url"], "supporting link");
    text(link.label, "supporting link label", 200);
    validateLink(link.url);
    if (links.has(link.url)) throw new Error("Duplicate supporting link in claim");
    links.add(link.url);
  }
};

const validateLink = (value: unknown): void => {
  if (typeof value !== "string" || value.length > 2_048 || value !== value.trim()) {
    throw new Error("Preliminary summary link is invalid");
  }
  const url = validateOutboundUrl(value, {
    label: "Preliminary summary link", allowedProtocols: ["https:"],
  });
  if (!url.ok || url.url.href !== value) throw new Error("Preliminary summary link is invalid");
};

const text = (value: unknown, label: string, maximum: number): void => {
  if (typeof value !== "string" || value.length === 0 || value.length > maximum ||
      value !== value.trim() || [...value].some((character) => {
        const code = character.codePointAt(0);
        return code !== undefined && (code <= 0x1f || code === 0x7f);
      })) {
    throw new Error(`Preliminary summary ${label} is invalid`);
  }
};
