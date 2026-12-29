# Sandbox qualification image only; never use as a production pin without review.
FROM sm-reddit-sandbox-base:20261228-a65f
LABEL social-monitor.reddit-history-candidate="sandbox-only"
USER root
COPY --chmod=0644 libs/ingestion/adapters/source/reddit/reddit-multi-pass-collector.ts /app/libs/ingestion/adapters/source/reddit/reddit-multi-pass-collector.ts
COPY --chmod=0644 libs/ingestion/adapters/source/reddit/reddit-source.provider.ts /app/libs/ingestion/adapters/source/reddit/reddit-source.provider.ts
COPY --chmod=0644 libs/ingestion/adapters/source/reddit/reddit-historical-best-effort.ts /app/libs/ingestion/adapters/source/reddit/reddit-historical-best-effort.ts
COPY --chmod=0644 libs/ingestion/adapters/persistence/prisma/prisma-source-item.repository.ts /app/libs/ingestion/adapters/persistence/prisma/prisma-source-item.repository.ts
COPY --chmod=0644 libs/ingestion/adapters/persistence/prisma/prisma-source-item-batch-writer.ts /app/libs/ingestion/adapters/persistence/prisma/prisma-source-item-batch-writer.ts
COPY --chmod=0644 scripts/run-reader-summary-clean-real-day-collection.ts /app/scripts/run-reader-summary-clean-real-day-collection.ts
COPY --chmod=0644 scripts/lib/clean-real-day-collection-report.ts /app/scripts/lib/clean-real-day-collection-report.ts
COPY --chmod=0644 scripts/lib/clean-real-day-provider-acquisition.ts /app/scripts/lib/clean-real-day-provider-acquisition.ts
COPY --chmod=0644 scripts/lib/reddit-historical-missing-only.ts /app/scripts/lib/reddit-historical-missing-only.ts
COPY --chmod=0644 scripts/lib/reader-summary-clean-real-day-collection-artifact.ts /app/scripts/lib/reader-summary-clean-real-day-collection-artifact.ts
COPY --chmod=0644 scripts/lib/reader-summary-clean-real-day-collection-cli.ts /app/scripts/lib/reader-summary-clean-real-day-collection-cli.ts
USER node
