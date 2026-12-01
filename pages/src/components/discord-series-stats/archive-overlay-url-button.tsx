import type { ReactElement } from "react";
import { Button } from "../button/button";
import type { ArchiveOverlayUrlButtonProps } from "./types";

export function ArchiveOverlayUrlButton({ label, disabled, onCopy }: ArchiveOverlayUrlButtonProps): ReactElement {
  return (
    <Button onClick={onCopy} disabled={disabled} variant="primary">
      {label}
    </Button>
  );
}
