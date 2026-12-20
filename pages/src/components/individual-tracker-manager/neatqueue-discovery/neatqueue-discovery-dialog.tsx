import type React from "react";
import { Alert } from "../../alert/alert";
import { Button } from "../../button/button";
import { Dialog } from "../../dialog/dialog";
import { Heading } from "../../heading/heading";
import type { NeatQueueDiscoverySnapshot, NeatQueueDiscoverySeries } from "./types";
import styles from "./neatqueue-discovery-dialog.module.css";

interface NeatQueueDiscoveryDialogProps {
  readonly state: NeatQueueDiscoverySnapshot;
  readonly onClose: () => void;
  readonly onRefresh: () => void;
  readonly onFollow: (series: NeatQueueDiscoverySeries) => void;
}

function DiscoverySeriesRow({
  series,
  busy,
  isFollowing,
  onFollow,
}: {
  readonly series: NeatQueueDiscoverySeries;
  readonly busy: boolean;
  readonly isFollowing: boolean;
  readonly onFollow: () => void;
}): React.ReactElement {
  return (
    <li className={styles.series}>
      <div className={styles.seriesDetails}>
        <Heading tagName="h3" styleAs="h5">
          {series.title}
        </Heading>
        <p>{series.subtitle}</p>
        {series.teams.length > 0 && <p>{series.teams.map((team) => team.name).join(" vs ")}</p>}
      </div>
      <Button
        type="button"
        size="small"
        variant={series.isFollowed ? "secondary" : "primary"}
        disabled={series.isFollowed || isFollowing}
        loading={busy}
        onClick={onFollow}
      >
        {series.isFollowed ? "Following" : busy ? "Following..." : "Track series"}
      </Button>
    </li>
  );
}

export function NeatQueueDiscoveryDialog({
  state,
  onClose,
  onRefresh,
  onFollow,
}: NeatQueueDiscoveryDialogProps): React.ReactElement | null {
  if (!state.isOpen) {
    return null;
  }

  const isFollowing = state.busySeriesKey != null;
  const footer = (
    <div className={styles.footer}>
      <Button type="button" variant="secondary" disabled={isFollowing} onClick={onClose}>
        Close
      </Button>
      <Button type="button" variant="secondary" disabled={state.isLoading || isFollowing} onClick={onRefresh}>
        {state.isLoading ? "Refreshing..." : "Refresh"}
      </Button>
    </div>
  );

  return (
    <Dialog
      open={true}
      title="Browse NeatQueue"
      onClose={onClose}
      footer={footer}
      closeDisabled={isFollowing}
      bodyClassName={styles.body}
    >
      <section className={styles.content} aria-live="polite" aria-busy={state.isLoading || isFollowing}>
        <p>Find active series across NeatQueue servers and add one to your trackers.</p>
        {state.errorMessage != null && <Alert variant="error">{state.errorMessage}</Alert>}
        {state.successMessage != null && <p role="status">{state.successMessage}</p>}
        {state.isLoading ? (
          <p>Loading active NeatQueue series...</p>
        ) : state.series.length === 0 ? (
          state.errorMessage == null && <p>No active NeatQueue series were found. Refresh to check again.</p>
        ) : (
          <ul className={styles.seriesList}>
            {state.series.map((series) => (
              <DiscoverySeriesRow
                key={series.key}
                series={series}
                busy={state.busySeriesKey === series.key}
                isFollowing={isFollowing}
                onFollow={(): void => {
                  onFollow(series);
                }}
              />
            ))}
          </ul>
        )}
      </section>
    </Dialog>
  );
}
