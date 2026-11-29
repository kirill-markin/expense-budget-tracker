import type { ReactElement } from "react";

import type { WebsiteComparison, WebsiteDimension, WebsiteVisitorDay } from "@/server/reports/websiteAnalytics";
import { formatCount } from "@/ui/bucketFormat";

import styles from "@/ui/MetricCard.module.css";

const WEB_LINK_LABELS: ReadonlyMap<string, string> = new Map([
  ["app_entry", "Open Nentaf"],
  ["blog_home_cta", "Blog CTA to home"],
  ["github", "GitHub"],
]);

const canonicalPath = (pageId: string): string => pageId === "home" ? "/" : `/${pageId.replace(":", "/")}`;

export const dimensionLabel = (dimension: WebsiteDimension, value: string): string => {
  if (dimension === "landing") return canonicalPath(value);
  if (dimension === "link") return value === "" ? "No curated click" : WEB_LINK_LABELS.get(value) ?? value;
  if (dimension === "referrer" && value === "") return "Unlisted or absent";
  if (dimension === "source" && value === "ai_assistant") return "AI assistant";
  if (dimension === "source" || dimension === "device") return value.charAt(0).toUpperCase() + value.slice(1);
  return value;
};

export const ComparisonTable = (props: Readonly<{
  dimension: WebsiteDimension;
  dimensionTitle: string;
  rows: ReadonlyArray<WebsiteComparison>;
  href: (value: string, engaged: boolean) => string;
}>): ReactElement => (
  <div className={styles.tableWrapper}>
    <table className={styles.table} data-testid="website-breakdown">
      <thead>
        <tr>
          <th scope="col">{props.dimensionTitle}</th>
          <th scope="col" className={styles.number}>Engaged</th>
          <th scope="col" className={styles.number}>Not engaged</th>
        </tr>
      </thead>
      <tbody>
        {props.rows.map((row) => {
          const label = dimensionLabel(props.dimension, row.value);
          return (
            <tr key={row.value}>
              <th scope="row">{label}</th>
              <td className={styles.number}>
                {row.engaged === 0 ? "0" : (
                  <a href={props.href(row.value, true)} aria-label={`${formatCount(row.engaged)} engaged visitor-days, ${label}`}>
                    {formatCount(row.engaged)}
                  </a>
                )}
              </td>
              <td className={styles.number}>
                {row.notEngaged === 0 ? "0" : (
                  <a href={props.href(row.value, false)} aria-label={`${formatCount(row.notEngaged)} not engaged visitor-days, ${label}`}>
                    {formatCount(row.notEngaged)}
                  </a>
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  </div>
);

export const VisitorDaysTable = (props: Readonly<{ days: ReadonlyArray<WebsiteVisitorDay> }>): ReactElement => (
  <div className={styles.tableWrapper} tabIndex={0} role="region" aria-label="Visitor-day table">
    <table className={styles.table} data-testid="website-visitor-days">
      <thead>
        <tr>
          <th scope="col">UTC day</th>
          <th scope="col">Measurement</th>
          <th scope="col">Engagement</th>
          <th scope="col">Landing page</th>
          <th scope="col">Clicked links</th>
          <th scope="col" className={styles.number}>Pages</th>
          <th scope="col">Active read</th>
          <th scope="col">Source</th>
          <th scope="col">Referrer site</th>
          <th scope="col">Device</th>
          <th scope="col">Locale</th>
        </tr>
      </thead>
      <tbody>
        {props.days.map((day, index) => (
          <tr key={index}>
            <th scope="row">{day.day}</th>
            <td>{day.subjectKind === "browser" ? "Recognized browser" : "Cookieless day"}</td>
            <td>{day.engaged ? "Engaged" : "Not engaged"}</td>
            <td>{canonicalPath(day.pageId)}</td>
            <td>{day.clickedLinks.length === 0 ? "—" : day.clickedLinks.map((link) => dimensionLabel("link", link)).join(", ")}</td>
            <td className={styles.number}>{formatCount(day.distinctPages)}</td>
            <td>{day.readPage ? "Yes" : "—"}</td>
            <td>{dimensionLabel("source", day.source)}</td>
            <td>{dimensionLabel("referrer", day.referrer ?? "")}</td>
            <td>{dimensionLabel("device", day.device)}</td>
            <td>{day.locale}</td>
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);
