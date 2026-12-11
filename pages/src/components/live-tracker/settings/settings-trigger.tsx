import type React from "react";
import classNames from "classnames";
import guiltySpark from "../../../assets/guilty-spark-icon.png";
import { SettingsCog } from "../../settings-cog/settings-cog";
import styles from "./settings-trigger.module.css";

interface SettingsTriggerProps {
  readonly compact: boolean;
  readonly onClick: () => void;
  readonly triggerRef?: React.Ref<HTMLButtonElement> | undefined;
}

export function SettingsTrigger({ compact, onClick, triggerRef }: SettingsTriggerProps): React.ReactElement {
  if (!compact) {
    return <SettingsCog onClick={onClick} ariaLabel="Open overlay settings" triggerRef={triggerRef} />;
  }

  return (
    <button
      ref={triggerRef}
      type="button"
      className={classNames(styles.trigger, styles.compact)}
      onClick={onClick}
      aria-label="Open overlay settings"
      aria-haspopup="dialog"
    >
      <img src={guiltySpark.src} alt="" className={styles.triggerIcon} />
    </button>
  );
}
