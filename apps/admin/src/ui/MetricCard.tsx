import Link from "next/link";
import type { ReactElement, ReactNode } from "react";

import type { NewReturningBucket } from "@/server/reports/newReturning";
import type { ReportPeriod } from "@/server/reports/period";
import { formatBucketLabel, formatCount, formatSelectedDays } from "@/ui/bucketFormat";

import styles from "./MetricCard.module.css";

type MetricCardProps = Readonly<{
  title: string;
  testId: string;
  notes?: ReadonlyArray<string>;
  description?: string;
  detailsLink?: Readonly<{ href: string; testId: string }>;
  children: ReactNode;
}>;

export const MetricHeading = (
  props: Readonly<{ id: string; title: string; notes?: ReadonlyArray<string> }>,
): ReactElement => {
  const { id, title, notes } = props;
  return (
    <div className={styles.heading}>
      <h2 id={id} className={styles.title}>{title}</h2>
      {notes !== undefined && notes.length > 0 && (
        <details>
          <summary className={styles.methodologyToggle} aria-label={`${title} methodology`}>
            <span aria-hidden="true">i</span>
          </summary>
          <ul className={styles.notes}>
            {notes.map((note: string) => <li key={note}>{note}</li>)}
          </ul>
        </details>
      )}
    </div>
  );
};

export const MetricCard = (props: MetricCardProps): ReactElement => {
  const { title, testId, notes, description, detailsLink, children } = props;
  const headingId = `${testId}-title`;
  return (
    <section className={styles.card} aria-labelledby={headingId} data-testid={testId}>
      <header className={styles.header}>
        <MetricHeading id={headingId} title={title} notes={notes} />
        {detailsLink !== undefined && (
          <Link
            href={detailsLink.href}
            prefetch={false}
            className={styles.detailsLink}
            data-testid={detailsLink.testId}
            aria-label={`Details for ${title}`}
          >
            Details
          </Link>
        )}
      </header>
      {description !== undefined && <p className={styles.description}>{description}</p>}
      {children}
    </section>
  );
};

export const MetricEmptyState = (props: Readonly<{ message: string }>): ReactElement => (
  <p className={styles.empty} data-testid="metric-empty-state">{props.message}</p>
);

export const NewReturningDataTable = (
  props: Readonly<{ period: ReportPeriod; buckets: ReadonlyArray<NewReturningBucket> }>,
): ReactElement => {
  const { period, buckets } = props;
  return (
    <details className={styles.details}>
      <summary>Data table</summary>
      <div className={styles.tableWrapper}>
        <table className={styles.table} data-testid="new-returning-table">
          <thead>
            <tr>
              <th scope="col">Bucket</th>
              <th scope="col">Selected days (UTC)</th>
              <th scope="col" className={styles.number}>New</th>
              <th scope="col" className={styles.number}>Returning</th>
              <th scope="col" className={styles.number}>Total</th>
            </tr>
          </thead>
          <tbody>
            {buckets.map((bucket: NewReturningBucket) => (
              <tr key={bucket.bucketStart}>
                <th scope="row">
                  {formatBucketLabel(period, bucket.bucketStart)}
                  {bucket.inProgress && <span className={styles.inProgress}>in progress</span>}
                </th>
                <td>{formatSelectedDays(bucket)}</td>
                <td className={styles.number}>{formatCount(bucket.newCount)}</td>
                <td className={styles.number}>{formatCount(bucket.returningCount)}</td>
                <td className={styles.number}>{formatCount(bucket.newCount + bucket.returningCount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
};
