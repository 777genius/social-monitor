import { readerValueClassificationMetadata } from './reader-value-classification-metadata';
import type { ReaderPostAssessmentIdentityBuilder, ReaderPostAssessmentPreparation, ReaderPostAssessmentSource } from
  "@social-monitor/summary/application/contracts/reader-post-assessment-identity";
import type { ReaderValueInputBuilder } from "../../application/contracts/reader-value-inventory";
import { classifyReaderValueSourceKind } from "../../domain/reader-value/reader-value-source-kind";
import { readReaderValueCapture } from "./reader-value-capture";
import { readReaderValueQuotedContext } from "./reader-value-quoted-context";
import { readerValueScoringConfiguration, type ReaderValueScoringProvider } from "./reader-value-provider-config";
import { readerValueRequestMatches } from "./reader-value-request-guard";
import { READER_VALUE_INVENTORY_MAX_SOURCE_BYTES } from "./prisma-reader-value-inventory";
import { READER_VALUE_SCHEMA_VERSION } from "../../domain/reader-value/reader-value-assessment";

/** Reuses normal current input authority without reading another snapshot or calling a model. */
export class ReaderPostCurrentAssessmentIdentityAdapter implements ReaderPostAssessmentIdentityBuilder {
  readonly maxSourceBytes = READER_VALUE_INVENTORY_MAX_SOURCE_BYTES;
  constructor(private readonly builder: ReaderValueInputBuilder,
    private readonly provider: ReaderValueScoringProvider) {}

  get auditConfiguration() { return { provider: this.provider, ...readerValueScoringConfiguration(this.provider),
    resultSchemaVersion: READER_VALUE_SCHEMA_VERSION }; }

  prepare(source: ReaderPostAssessmentSource) {
    const result = this.inspect(source);
    return result.kind === "ready" ? result.identity : undefined;
  }

  inspect(source: ReaderPostAssessmentSource): ReaderPostAssessmentPreparation {
    const metadata = readerValueClassificationMetadata(source.providerKey, source.sourceMetadata, source.providerMetadata, source.canonicalUrl, source.sourceBindingConfig ?? {});
    if (!classifyReaderValueSourceKind(source.providerKey, metadata, source.canonicalUrl).supported) {
      const incomplete = source.providerKey === "telegram" &&
        (source.sourceMetadata.nativeContentComplete !== true || source.sourceMetadata.nativeContentIncomplete !== false ||
          source.providerMetadata.nativeContentComplete !== true || source.providerMetadata.nativeContentIncomplete !== false);
      return { kind: "unavailable", reason: incomplete ? "incomplete_source" : "unsupported_kind" };
    }
    const prepared = this.builder.prepare({ ...source,
      ...readReaderValueQuotedContext(source.sourceMetadata, source.providerMetadata, source.canonicalUrl),
      ...readReaderValueCapture(source.sourceMetadata, source.providerKey, source.title, source.body,
        { sourceItemId: source.sourceItemId, canonicalUrl: source.canonicalUrl }),
    }, source.contentHash);
    if (!prepared.ok) return { kind: "unavailable", reason: "invalid_input" };
    if (prepared.value.terminalFailure !== undefined) {
      return { kind: "unavailable", reason: prepared.value.terminalFailure };
    }
    const input = prepared.value;
    return { kind: "ready", identity: { interestId: input.interestId, sourceItemId: input.sourceItemId,
      sourceRevisionKey: input.sourceRevisionKey, sourceSnapshotSha256: input.sourceSnapshotSha256,
      interestSha256: input.interestSha256, rubricVersion: input.rubricVersion,
      rubricSha256: input.rubricSha256, inputBuilderVersion: input.inputBuilderVersion,
      modelConfigVersion: input.modelConfigVersion, requestSha256: input.requestSha256,
      ...(input.snapshot.quotedContext === undefined ? {} : { quotedContext: input.snapshot.quotedContext }),
      ...(input.snapshot.quotedPost === undefined ? {} : { quotedContextCaptured: true as const }),
      matchesInputSha256: (inputSha256: string) => readerValueRequestMatches({ ...input, inputSha256 }, this.provider),
    } };
  }
}
