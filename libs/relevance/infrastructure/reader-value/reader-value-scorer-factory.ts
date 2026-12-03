import type { Clock } from '@social-monitor/shared-kernel';
import type { ReaderValueScorer } from '../../application/contracts/reader-value-assessment-store';
import { OpenRouterReaderValueScorer } from './openrouter-reader-value-scorer';
import { OpenAiDecisionsReaderValueScorer } from './openai-decisions-reader-value-scorer';
import { ScaleDownReaderValueScorer } from './scaledown-reader-value-scorer';
import type { ReaderValueScoringProvider } from './reader-value-provider-config';

type ScorerFactory = (key: string, clock: Clock, transport: typeof fetch) => ReaderValueScorer;

// Composition selects the same typed provider for preparation and dispatch.
// Adding a provider requires its configuration and an implementation here.
const factories = {
  'openrouter-systemone': (key, clock, transport) => new OpenRouterReaderValueScorer(key, clock, transport),
  'openai-decisions': (key, clock, transport) => new OpenAiDecisionsReaderValueScorer(key, clock, transport),
  'scaledown-decisions': (key, clock, transport) => new ScaleDownReaderValueScorer(key, clock, transport),
} satisfies Record<ReaderValueScoringProvider, ScorerFactory>;

export function createReaderValueScorer(provider: ReaderValueScoringProvider, key: string,
  clock: Clock, transport: typeof fetch = fetch): ReaderValueScorer {
  if (!Object.hasOwn(factories, provider)) throw new Error('Unsupported reader value scoring provider');
  return factories[provider](key, clock, transport);
}
