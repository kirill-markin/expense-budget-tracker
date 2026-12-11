import Link from "next/link";
import type { ReactElement } from "react";

import { LEVEL1_OVERVIEW_PATH, serializeLevel1Filters, type Level1Filters } from "@/server/reports/level1Filters";

import styles from "./level1.module.css";

export const ActivityDetailsHeader = (
  props: Readonly<{ title: string; filters: Level1Filters | null }>,
): ReactElement => {
  const { title, filters } = props;
  const backHref = filters === null
    ? LEVEL1_OVERVIEW_PATH
    : `${LEVEL1_OVERVIEW_PATH}?${serializeLevel1Filters(filters)}`;

  return (
    <header>
      <h1 className={styles.title}>{title}</h1>
      {filters !== null && (
        <p className={styles.summary}>
          {filters.range.from} – {filters.range.to} UTC · Grouped by {filters.period}
        </p>
      )}
      <p><Link href={backHref} data-testid="level1-details-back">Back to Level 1 metrics</Link></p>
    </header>
  );
};
