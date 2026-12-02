import type { ArchiveOverlayUrlSnapshot } from "./types";

export class ArchiveOverlayUrlStore {
  private snapshot: ArchiveOverlayUrlSnapshot = { copied: false };
  private readonly subscribers = new Set<() => void>();

  public subscribe(listener: () => void): () => void {
    this.subscribers.add(listener);
    return (): void => {
      this.subscribers.delete(listener);
    };
  }

  public getSnapshot(): ArchiveOverlayUrlSnapshot {
    return this.snapshot;
  }

  public update(snapshot: ArchiveOverlayUrlSnapshot): void {
    this.snapshot = snapshot;
    for (const subscriber of this.subscribers) {
      subscriber();
    }
  }
}
