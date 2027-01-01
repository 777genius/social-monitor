import { requireSourceCursorProvider } from '../../domain/value-objects/source-cursor-provider';
import type { FindScanCursorQuery, SaveScanCursorCommand, ScanCursorRepositoryPort, ScanCursorRecord } from '../../ports';

export class InMemoryScanCursorRepository implements ScanCursorRepositoryPort {
  private readonly cursors = new Map<string, ScanCursorRecord>();

  async save(command: SaveScanCursorCommand): Promise<void> {
    const { scan, ...record } = command;
    void scan;
    this.cursors.set(this.key(record), record);
  }

  async findBySourceBinding(query: FindScanCursorQuery): Promise<ScanCursorRecord | null> {
    return this.cursors.get(this.key(query)) ?? null;
  }

  private key(query: FindScanCursorQuery): string {
    return JSON.stringify([query.tenantId, query.workspaceId, query.sourceBindingId, requireSourceCursorProvider(query.providerKey)]);
  }
}
