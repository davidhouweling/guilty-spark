import type React from "react";
import { useSyncExternalStore } from "react";
import type { IndividualTrackerService } from "../../../services/individual-tracker/types";
import { NeatQueueDiscoveryDialog } from "./neatqueue-discovery-dialog";
import { NeatQueueDiscoveryPresenter } from "./neatqueue-discovery-presenter";
import { NeatQueueDiscoveryStore } from "./neatqueue-discovery-store";

interface CreateNeatQueueDiscoverySectionConfig {
  readonly individualTrackerService: IndividualTrackerService;
  readonly onFollowed: () => Promise<void>;
}

interface CreateNeatQueueDiscoverySectionResult {
  readonly controller: NeatQueueDiscoveryPresenter;
  readonly Component: () => React.ReactElement;
}

export function createNeatQueueDiscoverySection({
  individualTrackerService,
  onFollowed,
}: CreateNeatQueueDiscoverySectionConfig): CreateNeatQueueDiscoverySectionResult {
  const store = new NeatQueueDiscoveryStore();
  const controller = new NeatQueueDiscoveryPresenter({ individualTrackerService, onFollowed, store });
  const Component = (): React.ReactElement => {
    const snapshot = useSyncExternalStore(
      (listener) => controller.subscribe(listener),
      () => controller.getSnapshot(),
      () => controller.getSnapshot(),
    );

    return (
      <NeatQueueDiscoveryDialog
        state={snapshot}
        onClose={(): void => {
          controller.close();
        }}
        onRefresh={(): void => {
          controller.refresh();
        }}
        onFollow={(series): void => {
          controller.follow(series);
        }}
      />
    );
  };

  return { controller, Component };
}
