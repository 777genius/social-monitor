import { DomainError, err, ok, type Result } from "@social-monitor/shared-kernel";

import type { PreliminaryPublicationCleanup, PreliminaryPublicationCleanupResult } from
  "../../application/contracts/preliminary-publication-cleanup";

export class CleanupPreliminaryPublicationsUseCase {
  constructor(private readonly store: PreliminaryPublicationCleanup) {}

  async execute(): Promise<Result<PreliminaryPublicationCleanupResult, DomainError>> {
    try { return ok(await this.store.cleanup()); } catch {
      return err(new DomainError("external.dependency_unavailable", "Preliminary publication cleanup is unavailable"));
    }
  }
}
