export type PreliminaryPublicationCleanupResult = Readonly<{ scanned: number; erased: number }>;

/** A bounded page independent of assessment storage, including import-only scopes. */
export interface PreliminaryPublicationCleanup {
  cleanup(): Promise<PreliminaryPublicationCleanupResult>;
}
