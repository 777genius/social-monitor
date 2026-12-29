import type { PublicationRuntimeClient as PoolClient } from "./reader-summary-weekly-publication-github-fixture";
import type { ReaderSummaryPublicationRunningFixture as Fixture } from "./reader-summary-publication-postgres-running-fixture";
import { assertPostgres as assert } from "./reader-summary-publication-postgres-assertions";

export const assertNoPublication = async (
  client: PoolClient,
  fixture: Fixture,
): Promise<void> => {
  const rows = await client.query<{
    readonly artifacts: string; readonly evidence: string; readonly jobs: string;
    readonly outbox: string; readonly publications: string;
  }>(
    `SELECT
       (SELECT count(*) FROM reader_summary_publications
         WHERE reader_summary_job_id = $1
            OR reader_summary_artifact_id = $2) AS publications,
       (SELECT count(*) FROM reader_summary_artifacts
         WHERE id = $2 AND status = 'RUNNING') AS artifacts,
       (SELECT count(*) FROM reader_summary_jobs
         WHERE id = $1 AND status = 'RUNNING') AS jobs,
       (SELECT count(*) FROM reader_summary_weekly_publication_evidence
         WHERE reader_summary_job_id = $1 OR reader_summary_artifact_id = $2) AS evidence,
       (SELECT count(*) FROM outbox_events WHERE correlation_id = $3::text) AS outbox`,
    [fixture.jobId, fixture.artifactId, fixture.jobId],
  );
  assert(
    rows.rows[0]?.publications === "0" &&
      rows.rows[0]?.artifacts === "1" && rows.rows[0]?.jobs === "1" &&
      rows.rows[0]?.evidence === "0" && rows.rows[0]?.outbox === "0",
    "failed-closed attempt wrote publication state or promoted its candidate",
  );
};
export const assertPublishedExactlyOnce = async (
  client: PoolClient,
  fixture: Fixture,
  status: "COMPLETED" | "NO_SIGNAL",
): Promise<void> => {
  const counts = await client.query<{
    readonly publications: string;
    readonly outbox: string;
    readonly visible: string;
  }>(
    `SELECT
       (SELECT count(*) FROM reader_summary_publications
         WHERE reader_summary_job_id = $1) AS publications,
       (SELECT count(*) FROM outbox_events WHERE id = $2) AS outbox,
       (SELECT count(*) FROM reader_summary_artifacts
         WHERE id = $3 AND status = $4::"SummaryStatus") AS visible`,
    [fixture.jobId, fixture.eventId, fixture.artifactId, status],
  );
  assert(
    counts.rows[0]?.publications === "1" &&
      counts.rows[0]?.outbox === "1" &&
      counts.rows[0]?.visible === "1",
    `${status} must retain one proof, outbox event, and public artifact`,
  );
};
