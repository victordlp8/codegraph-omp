export class SessionLedger {
  readonly #inspectedFiles = new Set<string>();
  readonly #deliveredSymbols = new Map<string, string>();
  readonly #inspectedSymbolIds = new Set<string>();
  readonly #inspectedSymbolNames = new Set<string>();
  #warnedMissingCli = false;
  #dirtySinceLastSync = false;

  markFileInspected(relPath: string): void {
    this.#inspectedFiles.add(relPath);
  }

  hasInspectedFile(relPath: string): boolean {
    return this.#inspectedFiles.has(relPath);
  }

  shouldDeliverSymbol(nodeId: string, contentHash: string): boolean {
    return this.#deliveredSymbols.get(nodeId) !== contentHash;
  }

  recordSymbolDelivered(nodeId: string, contentHash: string): void {
    this.#deliveredSymbols.set(nodeId, contentHash);
  }

  markSymbolQueried(nodeId: string, symbolName: string): void {
    if (nodeId) this.#inspectedSymbolIds.add(nodeId);
    if (symbolName) this.#inspectedSymbolNames.add(symbolName.toLowerCase());
  }

  isSymbolUnlocked(nodeId: string, symbolName: string): boolean {
    return (
      this.#inspectedSymbolIds.has(nodeId) ||
      this.#inspectedSymbolNames.has(symbolName.toLowerCase())
    );
  }

  markDirty(): void {
    this.#dirtySinceLastSync = true;
  }

  clearDirty(): void {
    this.#dirtySinceLastSync = false;
  }

  get dirtySinceLastSync(): boolean {
    return this.#dirtySinceLastSync;
  }

  markWarnedMissingCli(): boolean {
    if (this.#warnedMissingCli) return false;
    this.#warnedMissingCli = true;
    return true;
  }

  reset(): void {
    this.#inspectedFiles.clear();
    this.#deliveredSymbols.clear();
    this.#inspectedSymbolIds.clear();
    this.#inspectedSymbolNames.clear();
    this.#dirtySinceLastSync = false;
  }
}
