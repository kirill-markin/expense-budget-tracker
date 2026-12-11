import Link from "next/link";
import type { ReactElement } from "react";

import type { Level1FilterError } from "@/server/reports/level1Filters";

import styles from "./level1.module.css";

export const FilterErrorMessage = (props: Readonly<{ error: Level1FilterError; resetHref: string }>): ReactElement => (
  <div className={styles.error} role="alert" data-testid="level1-filter-error">
    <strong>Invalid {props.error.parameter}: {JSON.stringify(props.error.value)}</strong>
    <span>{props.error.message}.</span>
    <Link href={props.resetHref}>Reset the filters</Link>
  </div>
);
