import type { AllStreamerSettings } from "../live-tracker/settings/types";
import { buildArchiveOverlayUrl } from "./archive-overlay-url";
import type { ArchiveOverlayUrlSnapshot, ArchiveOverlayUrlViewModel } from "./types";
import type { ArchiveOverlayUrlStore } from "./archive-overlay-url-store";

interface Config {
  readonly store: ArchiveOverlayUrlStore;
}

export class ArchiveOverlayUrlPresenter {
  private readonly config: Config;
  private copyTimer: ReturnType<typeof setTimeout> | null = null;
  private isDisposed = false;

  public constructor(config: Config) {
    this.config = config;
  }

  public present(snapshot: ArchiveOverlayUrlSnapshot): ArchiveOverlayUrlViewModel {
    return {
      label: snapshot.copied ? "Copied!" : "Copy URL for OBS",
      disabled: snapshot.copied,
    };
  }

  public copy(settings: AllStreamerSettings, stableTeamSlotsAvailable: boolean): void {
    if (!this.isDisposed) {
      void this.copyAsync(settings, stableTeamSlotsAvailable);
    }
  }

  public dispose(): void {
    this.isDisposed = true;
    if (this.copyTimer !== null) {
      clearTimeout(this.copyTimer);
      this.copyTimer = null;
    }
  }

  private async copyAsync(settings: AllStreamerSettings, stableTeamSlotsAvailable: boolean): Promise<void> {
    try {
      const url = buildArchiveOverlayUrl(window.location.href, settings, stableTeamSlotsAvailable);
      await navigator.clipboard.writeText(url);
    } catch (error) {
      console.error("Failed to copy archive overlay URL:", error);
      return;
    }

    if (this.isDisposed) {
      return;
    }
    this.config.store.update({ copied: true });
    if (this.copyTimer !== null) {
      clearTimeout(this.copyTimer);
    }
    this.copyTimer = setTimeout((): void => {
      this.copyTimer = null;
      this.config.store.update({ copied: false });
    }, 2000);
  }
}
