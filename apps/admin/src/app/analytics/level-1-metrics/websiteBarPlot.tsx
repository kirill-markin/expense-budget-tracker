"use client";

import { useEffect, useId, useRef, useState, type FocusEvent, type KeyboardEvent, type PointerEvent, type ReactElement } from "react";

import type { ReportPeriod } from "@/server/reports/period";
import { formatCount } from "@/ui/bucketFormat";
import interactionStyles from "@/ui/NewReturningBarChart.module.css";

import styles from "./websiteMetrics.module.css";

export type ChartBucket = Readonly<{
  start: string;
  label: string;
  selectedDays: string;
  count: number | null;
  coverage: string;
  faded: boolean;
}>;

type Props = Readonly<{
  buckets: ReadonlyArray<ChartBucket>;
  period: ReportPeriod;
  label: string;
}>;

const PLOT_HEIGHT = 160;

const bucketTitle = (period: ReportPeriod, bucket: ChartBucket): string =>
  period === "day" ? `${bucket.label} UTC` : `${bucket.label} (${bucket.selectedDays} UTC)`;

export const WebsiteBarPlot = (props: Props): ReactElement => {
  const { buckets, period, label } = props;
  const chartId = useId();
  const [tabStopIndex, setTabStopIndex] = useState(0);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const pointerInside = useRef(false);
  const peak = Math.max(0, ...buckets.map((bucket): number => bucket.count ?? 0));
  const tickStep = Math.max(1, Math.ceil(peak / 4));
  const tickCount = Math.max(1, Math.ceil(peak / tickStep));
  const scale = PLOT_HEIGHT / (tickCount * tickStep);
  const ticks = Array.from({ length: tickCount + 1 }, (_, index): number => (tickCount - index) * tickStep);
  const plotWidth = Math.max(buckets.length, 1);
  const first = buckets[0];
  const last = buckets.at(-1);
  const showZero = peak === 0 && buckets.some((bucket): boolean => bucket.count === 0);

  const active = activeIndex === null ? undefined : buckets[activeIndex];
  const detailsOpen = active !== undefined;
  const bucketId = (index: number): string => `${chartId}-bucket-${index}`;

  useEffect(() => {
    if (!detailsOpen) return;
    const dismissOnEscape = (event: globalThis.KeyboardEvent): void => {
      if (event.key === "Escape") setActiveIndex(null);
    };
    document.addEventListener("keydown", dismissOnEscape, true);
    return () => document.removeEventListener("keydown", dismissOnEscape, true);
  }, [detailsOpen]);

  const leavePlot = (event: PointerEvent<HTMLDivElement>): void => {
    pointerInside.current = false;
    const focusInside = event.currentTarget.contains(event.currentTarget.ownerDocument.activeElement);
    setActiveIndex((index) => focusInside && index !== null ? tabStopIndex : null);
  };

  const blurPlot = (event: FocusEvent<HTMLDivElement>): void => {
    if (!pointerInside.current && !event.currentTarget.contains(event.relatedTarget)) setActiveIndex(null);
  };

  const moveFocus = (event: KeyboardEvent<SVGRectElement>, index: number): void => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;

    let nextIndex: number;
    switch (event.key) {
      case "ArrowLeft":
        nextIndex = index - 1;
        break;
      case "ArrowRight":
        nextIndex = index + 1;
        break;
      case "Home":
        nextIndex = 0;
        break;
      case "End":
        nextIndex = buckets.length - 1;
        break;
      default:
        return;
    }

    event.preventDefault();
    if (nextIndex >= 0 && nextIndex < buckets.length && nextIndex !== index) {
      event.currentTarget.ownerDocument.getElementById(bucketId(nextIndex))?.focus();
    }
  };

  return (
    <div
      className={styles.plot}
      onPointerEnter={() => { pointerInside.current = true; }}
      onPointerLeave={leavePlot}
      onBlur={blurPlot}
    >
      <div className={styles.axis} aria-hidden="true">
        {ticks.map((tick) => <span key={tick}>{formatCount(tick)}</span>)}
      </div>
      <div className={styles.plotArea}>
        <svg
          viewBox={`0 0 ${plotWidth} ${PLOT_HEIGHT}`}
          preserveAspectRatio="none"
          role="group"
          aria-label={`${label} website visitors per UTC ${period}`}
          aria-describedby={`${chartId}-instructions`}
        >
          <desc id={`${chartId}-instructions`}>
            Use the Left and Right arrow keys to explore periods, or Home and End to jump to the first or last period.
            Press Escape to dismiss the period details.
          </desc>
          {ticks.map((tick) => (
            <line
              key={tick}
              x1="0"
              x2={plotWidth}
              y1={PLOT_HEIGHT - tick * scale}
              y2={PLOT_HEIGHT - tick * scale}
              stroke="var(--grid-line)"
              vectorEffect="non-scaling-stroke"
              aria-hidden="true"
            />
          ))}
          {buckets.map((bucket, index) => {
            const { count } = bucket;
            const height = count === 0 ? 2 : (count ?? 0) * scale;
            const value = count === null ? "" : ` ${label}: ${formatCount(count)}.`;
            return (
              <g key={bucket.start}>
                {count !== null && (
                  <rect
                    x={index + 0.12}
                    y={PLOT_HEIGHT - height}
                    width="0.76"
                    height={height}
                    fill={count === 0 ? "var(--muted)" : "var(--website-series-color)"}
                    opacity={bucket.faded ? 0.5 : 1}
                    aria-hidden="true"
                  />
                )}
                <rect
                  className={interactionStyles.hit}
                  x={index}
                  y="0"
                  width="1"
                  height={PLOT_HEIGHT}
                  fill="transparent"
                  vectorEffect="non-scaling-stroke"
                  id={bucketId(index)}
                  tabIndex={index === tabStopIndex ? 0 : -1}
                  role="img"
                  aria-label={`${bucketTitle(period, bucket)}. ${bucket.coverage}.${value}`}
                  data-testid="website-chart-bucket"
                  onPointerEnter={() => setActiveIndex(index)}
                  onFocus={() => {
                    setTabStopIndex(index);
                    setActiveIndex(index);
                  }}
                  onKeyDown={(event) => moveFocus(event, index)}
                />
              </g>
            );
          })}
        </svg>
        {showZero && <span className={styles.zero}>0 visitors in covered time</span>}
      </div>
      {first !== undefined && (
        <div className={styles.dates} aria-hidden="true">
          <span>{first.label}</span>
          {last !== undefined && last !== first && <span>{last.label}</span>}
        </div>
      )}
      <div className={styles.bucketDetails} aria-hidden="true">
        {active !== undefined && (
          <span data-testid="website-chart-details">
            <strong>{bucketTitle(period, active)}</strong>
            <span className={styles.bucketCoverage}> · {active.coverage}</span>
            {active.count !== null && ` · ${label}: ${formatCount(active.count)}`}
          </span>
        )}
      </div>
    </div>
  );
};
