import type React from "react";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { IndividualTrackerService } from "../../../services/individual-tracker/types";
import type { IndividualTrackerViewService } from "../../../services/individual-tracker/view-types";
import { createAddTrackerDialogSection } from "../../individual-tracker/add-tracker-dialog/create";
import { createMatchSelectionDialogSection } from "../../individual-tracker/match-selection-dialog/create";
import { createManualSeriesDialogSection } from "../../individual-tracker/manual-series-dialog/create";
import { createNeatQueueDiscoverySection } from "../neatqueue-discovery/create";
import { LiveTrackersPresenter } from "./live-trackers-presenter";
import { LiveTrackersStore } from "./live-trackers-store";
import type { LiveTrackersController, LiveTrackersSectionController } from "./types";
import { LiveTrackersSectionView } from "./live-trackers";
import { NeatQueuePresentationDialog } from "./neatqueue-presentation-dialog";

interface LiveTrackersSectionInternalProps {
  readonly controller: LiveTrackersSectionController;
  readonly individualTrackerService: IndividualTrackerService;
  readonly individualTrackerViewService: IndividualTrackerViewService;
}

function LiveTrackersSectionInternal({
  controller,
  individualTrackerService,
  individualTrackerViewService,
}: LiveTrackersSectionInternalProps): React.ReactElement {
  const AddTrackerDialogSection = useMemo(
    () =>
      createAddTrackerDialogSection({
        individualTrackerService,
      }),
    [individualTrackerService],
  );
  const MatchSelectionDialogSection = useMemo(
    () =>
      createMatchSelectionDialogSection({
        individualTrackerService,
      }),
    [individualTrackerService],
  );
  const ManualSeriesDialogSection = useMemo(
    () =>
      createManualSeriesDialogSection({
        individualTrackerService,
        individualTrackerViewService,
      }),
    [individualTrackerService, individualTrackerViewService],
  );
  const neatQueueDiscovery = useMemo(
    () =>
      createNeatQueueDiscoverySection({
        individualTrackerService,
        onFollowed: async () => controller.refresh(),
      }),
    [controller, individualTrackerService],
  );
  const NeatQueueDiscoveryDialogSection = neatQueueDiscovery.Component;

  useEffect(() => {
    controller.start();
    return (): void => {
      controller.dispose();
    };
  }, [controller]);

  useEffect(() => {
    neatQueueDiscovery.controller.start();
    return (): void => {
      neatQueueDiscovery.controller.dispose();
    };
  }, [neatQueueDiscovery]);

  const snapshot = useSyncExternalStore(
    (listener) => controller.subscribe(listener),
    () => controller.getSnapshot(),
    () => controller.getSnapshot(),
  );
  const presentationDialog = controller.getNeatQueuePresentationDialog();

  return (
    <LiveTrackersSectionView
      errorMessage={snapshot.errorMessage}
      startWarning={snapshot.startWarning}
      trackerItems={controller.getTrackerItems()}
      getActions={(item) => controller.getActions(item)}
      onAddTracker={(): void => {
        controller.openAddDialog();
      }}
      onBrowseNeatQueue={(): void => {
        neatQueueDiscovery.controller.open();
      }}
      dialogs={
        <>
          <AddTrackerDialogSection
            isOpen={snapshot.isAddDialogOpen}
            onClose={(): void => {
              controller.closeAddDialog();
            }}
            onTrackerStarted={(): void => {
              controller.closeAddDialog();
              void controller.refresh();
            }}
            onStartUnconfirmedClosed={(): void => {
              controller.handleUnconfirmedStartClosed();
            }}
            onImportPendingClosed={(): void => {
              void controller.refresh();
            }}
          />
          {snapshot.matchSelectionDialogState != null && (
            <MatchSelectionDialogSection
              isOpen={true}
              trackerId={snapshot.matchSelectionDialogState.trackerId}
              trackerLabel={snapshot.matchSelectionDialogState.trackerLabel}
              xuid={snapshot.matchSelectionDialogState.xuid}
              initialSelectedMatchIds={snapshot.matchSelectionDialogState.initialSelectedMatchIds}
              initialGroupings={snapshot.matchSelectionDialogState.initialGroupings}
              initialSeriesGroups={snapshot.matchSelectionDialogState.initialSeriesGroups}
              searchStartTime={snapshot.matchSelectionDialogState.searchStartTime}
              hasActiveSeriesWarning={snapshot.matchSelectionDialogState.hasActiveSeriesWarning}
              onClose={(): void => {
                controller.closeMatchSelectionDialog();
              }}
              onSynced={(): void => {
                controller.closeMatchSelectionDialog();
                void controller.refresh();
              }}
            />
          )}
          {snapshot.manualSeriesDialogState != null && (
            <ManualSeriesDialogSection
              trackerId={snapshot.manualSeriesDialogState.trackerId}
              trackerLabel={snapshot.manualSeriesDialogState.trackerLabel}
              isOpen={true}
              onClose={(): void => {
                controller.closeManualSeriesDialog();
              }}
              onSeriesStarted={(): void => {
                controller.closeManualSeriesDialog();
                void controller.refresh();
              }}
              onSeriesEdited={(): void => {
                controller.closeManualSeriesDialog();
                void controller.refresh();
              }}
              initialData={snapshot.manualSeriesDialogState.initialData}
            />
          )}
          {presentationDialog != null && (
            <NeatQueuePresentationDialog
              {...presentationDialog}
              onClose={(): void => {
                controller.closeNeatQueuePresentationDialog();
              }}
              onTitleChange={(value): void => {
                controller.updateNeatQueueTitle(value);
              }}
              onTitleReset={(): void => {
                controller.resetNeatQueueTitle();
              }}
              onSubtitleChange={(value): void => {
                controller.updateNeatQueueSubtitle(value);
              }}
              onSubtitleReset={(): void => {
                controller.resetNeatQueueSubtitle();
              }}
              onTeamNameChange={(teamId, value): void => {
                controller.updateNeatQueueTeamName(teamId, value);
              }}
              onTeamNameReset={(teamId): void => {
                controller.resetNeatQueueTeamName(teamId);
              }}
              onTeamColorChange={(teamId, color): void => {
                controller.updateNeatQueueTeamColor(teamId, color);
              }}
              onSave={(): void => {
                controller.saveNeatQueuePresentation();
              }}
            />
          )}
          <NeatQueueDiscoveryDialogSection />
        </>
      }
    />
  );
}

interface CreateLiveTrackersSectionConfig {
  readonly individualTrackerService: IndividualTrackerService;
  readonly individualTrackerViewService: IndividualTrackerViewService;
  readonly navigateTo?: ((url: string) => void) | undefined;
  readonly confirmDelete?: ((message: string) => boolean) | undefined;
}

interface CreateLiveTrackersSectionResult {
  readonly controller: LiveTrackersController;
  readonly Component: () => React.ReactElement;
}

export function createLiveTrackersSection(config: CreateLiveTrackersSectionConfig): CreateLiveTrackersSectionResult {
  const store = new LiveTrackersStore();

  const presenter = new LiveTrackersPresenter({
    individualTrackerService: config.individualTrackerService,
    individualTrackerViewService: config.individualTrackerViewService,
    store,
    navigateTo: config.navigateTo,
    confirmDelete: config.confirmDelete,
  });

  const Component = (): React.ReactElement => (
    <LiveTrackersSectionInternal
      controller={presenter}
      individualTrackerService={config.individualTrackerService}
      individualTrackerViewService={config.individualTrackerViewService}
    />
  );

  return { controller: presenter, Component };
}
