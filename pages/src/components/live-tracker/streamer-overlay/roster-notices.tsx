import type { ReactElement } from "react";
import { Alert } from "../../alert/alert";
import type { LiveTrackerSubstitutionRenderModel } from "../types";

interface RosterNoticesProps {
  readonly recorded: readonly LiveTrackerSubstitutionRenderModel[];
  readonly derived: readonly string[];
}

export function RosterNotices({ recorded, derived }: RosterNoticesProps): ReactElement {
  return (
    <>
      {recorded.map((notice, index) => (
        <Alert key={`${notice.timestamp}:${index.toString()}`} variant="info" icon="↔️">
          <strong>{notice.playerInDisplayName}</strong> subbed in for <strong>{notice.playerOutDisplayName}</strong> (
          {notice.teamName})
        </Alert>
      ))}
      {derived.map((notice, index) => (
        <Alert key={`${notice}:${index.toString()}`} variant="info" icon="↔️">
          {notice}
        </Alert>
      ))}
    </>
  );
}
