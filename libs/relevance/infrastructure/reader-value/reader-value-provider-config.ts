import type { ReaderValueScoringConfiguration } from '../../application/contracts/reader-value-scoring-configuration';
import { READER_VALUE_INPUT_VERSION, READER_VALUE_MODEL, READER_VALUE_MODEL_CONFIG,
  READER_VALUE_RUBRIC_SHA256 } from '../../domain/reader-value/reader-value-config';
import { READER_VALUE_RUBRIC_VERSION } from '../../domain/reader-value/reader-value-rubric';

export const readerValueScoringProviders = ['openrouter-systemone', 'openai-decisions', 'scaledown-decisions'] as const;
export type ReaderValueScoringProvider = typeof readerValueScoringProviders[number];

const jevConfiguration: ReaderValueScoringConfiguration = Object.freeze({
  rubricVersion: READER_VALUE_RUBRIC_VERSION, rubricSha256: READER_VALUE_RUBRIC_SHA256,
  inputBuilderVersion: READER_VALUE_INPUT_VERSION, modelConfigVersion: READER_VALUE_MODEL_CONFIG,
  requestedModel: READER_VALUE_MODEL,
});
const decisionsConfiguration: ReaderValueScoringConfiguration = Object.freeze({
  rubricVersion: READER_VALUE_RUBRIC_VERSION, rubricSha256: READER_VALUE_RUBRIC_SHA256,
  inputBuilderVersion: 'reader-value-input.openai-decisions.v1',
  modelConfigVersion: 'openai-decisions.gpt-6-luna.reader-value.v1', requestedModel: 'gpt-6-luna',
});

const scaledownConfiguration: ReaderValueScoringConfiguration = Object.freeze({
  rubricVersion: READER_VALUE_RUBRIC_VERSION, rubricSha256: READER_VALUE_RUBRIC_SHA256,
  inputBuilderVersion: 'reader-value-input.scaledown-decisions.v1',
  modelConfigVersion: 'scaledown-decisions.classify-1.reader-value.v1', requestedModel: 'classify-1',
});

const configurations = Object.freeze({
  'openrouter-systemone': { configuration: jevConfiguration, keyName: 'OPENROUTER_API_KEY' },
  'openai-decisions': { configuration: decisionsConfiguration, keyName: 'OPENAI_API_KEY' },
  'scaledown-decisions': { configuration: scaledownConfiguration, keyName: 'SCALEDOWN_API_KEY' },
} satisfies Record<ReaderValueScoringProvider, {
  configuration: ReaderValueScoringConfiguration; keyName: string;
}>);

export function isReaderValueScoringProvider(value: string): value is ReaderValueScoringProvider {
  return Object.hasOwn(configurations, value);
}

export function readerValueScoringConfiguration(provider: ReaderValueScoringProvider): ReaderValueScoringConfiguration {
  if (!isReaderValueScoringProvider(provider)) throw new Error('Unsupported reader value scoring provider');
  return configurations[provider].configuration;
}

export function readerValueScoringKeyName(provider: ReaderValueScoringProvider): string {
  if (!isReaderValueScoringProvider(provider)) throw new Error('Unsupported reader value scoring provider');
  return configurations[provider].keyName;
}
