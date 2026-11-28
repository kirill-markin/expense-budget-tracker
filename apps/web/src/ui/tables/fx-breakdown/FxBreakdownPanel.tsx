"use client";

import { type ReactElement } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { NumericText } from "@/ui/NumericText";
import { cn } from "@/lib/cn";
import { buildLiveDataUrl, fetchLiveData } from "@/lib/liveDataFetch";
import type { NumberFormat } from "@/lib/locale";
import { getMonthEndDate } from "@/lib/monthUtils";
import type { FxBreakdownRow, FxBreakdownResult } from "@/server/budget/getFxBreakdown";
import { useFormat } from "@/ui/FormatProvider";
import alertStyles from "@/ui/Alert.module.css";

import { HorizontalTableScroll } from "@/ui/tables/shared/HorizontalTableScroll";
import { formatFxAmount } from "@/ui/tables/fx/format";
import { formatAmount, formatNumber } from "@/ui/tables/shared/format";
import panelStyles from "@/ui/tables/shared/TablePanel.module.css";
import tableStateStyles from "@/ui/tables/shared/TableStates.module.css";
import tableStyles from "@/ui/tables/shared/TableUi.module.css";
import { sumFxAdjustReport } from "./FxBreakdownPanel.logic";

type Props = Readonly<{
  month: string;
  reportingCurrency: string;
  refreshToken: string;
  onClose: () => void;
}>;

const formatRate = (value: number, numberFormat: NumberFormat): string => {
  if (value === 0) return "—";
  if (value === 1) return "1";
  return formatNumber(value, numberFormat, { minimumFractionDigits: 4, maximumFractionDigits: 6 });
};

const formatNative = (value: number, numberFormat: NumberFormat): string => {
  if (value === 0) return "0";
  return formatNumber(value, numberFormat, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};

export const FxBreakdownPanel = (props: Props): ReactElement => {
  const { month, reportingCurrency, refreshToken, onClose } = props;
  const { t } = useTranslation();
  const { numberFormat } = useFormat();

  const [rows, setRows] = useState<ReadonlyArray<FxBreakdownRow>>([]);
  const [closeValuationDate, setCloseValuationDate] = useState<string>(getMonthEndDate(month));
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const [panelWidth, setPanelWidth] = useState<number | null>(null);
  const [isDragging, setIsDragging] = useState<boolean>(false);
  const panelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!isDragging) return;

    const handleMouseMove = (e: MouseEvent): void => {
      const newWidth = window.innerWidth - e.clientX;
      const clamped = Math.max(320, Math.min(newWidth, window.innerWidth * 0.95));
      setPanelWidth(clamped);
    };

    const handleMouseUp = (): void => {
      setIsDragging(false);
    };

    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    return () => {
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
  }, [isDragging]);

  useEffect(() => {
    setLoading(true);
    setError(null);
    setCloseValuationDate(getMonthEndDate(month));

    const params = new URLSearchParams({ month });
    fetchLiveData(buildLiveDataUrl("/api/fx-breakdown", params, refreshToken))
      .then(async (response) => {
        if (!response.ok) {
          const text = await response.text();
          throw new Error(`${response.status}: ${text}`);
        }
        return response.json() as Promise<FxBreakdownResult>;
      })
      .then((result) => {
        setRows(result.rows);
        setCloseValuationDate(result.closeValuationDate);
      })
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        setLoading(false);
      });
  }, [month, refreshToken]);

  const closePanel = useCallback((): void => {
    onClose();
  }, [onClose]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "Escape") closePanel();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [closePanel]);

  const totalFxAdjust = sumFxAdjustReport(rows);
  const subtitle = closeValuationDate === getMonthEndDate(month)
    ? month
    : t("budget.fxBreakdownAsOf", { month, date: closeValuationDate });

  return (
    <>
      <div data-bleed className={panelStyles.overlayBackdrop} onClick={closePanel} />
      <div data-bleed className={panelStyles.sidePanel} ref={panelRef} style={panelWidth !== null ? { width: panelWidth } : undefined}>
        <div
          className={cn(panelStyles.panelResizeHandle, isDragging ? panelStyles.panelResizeHandleDragging : "")}
          onMouseDown={(e) => { e.preventDefault(); setIsDragging(true); }}
        />
        <div className={panelStyles.panelHeader}>
          <div>
            <div className={panelStyles.panelTitle}>{t("budget.fxBreakdown")}</div>
            <div className={panelStyles.panelSubtitle}>{subtitle}</div>
          </div>
          <button className={panelStyles.panelCloseButton} type="button" onClick={closePanel}>
            &times;
          </button>
        </div>

        {error !== null && (
          <div className={alertStyles.alert} style={{ margin: "8px 16px" }}>
            <strong>{t("budget.fxBreakdownFailed")}</strong>
            <span>{error}</span>
          </div>
        )}

        <div className={panelStyles.panelBody}>
          <HorizontalTableScroll inPanel stickyFirstColumn>
            <table className={tableStyles.table}>
              <thead>
                <tr>
                  <th className={tableStyles.headCell}>{t("table.currency")}</th>
                  <th className={cn(tableStyles.headCell, tableStyles.headCellRight)}>{t("budget.fxBreakdownOpen")}</th>
                  <th className={cn(tableStyles.headCell, tableStyles.headCellRight)}>{t("budget.fxBreakdownRate")}</th>
                  <th className={cn(tableStyles.headCell, tableStyles.headCellRight)}>{t("budget.fxBreakdownOpenCurrency", { currency: reportingCurrency })}</th>
                  <th className={cn(tableStyles.headCell, tableStyles.headCellRight)}>{t("budget.fxBreakdownFlowCurrency", { currency: reportingCurrency })}</th>
                  <th className={cn(tableStyles.headCell, tableStyles.headCellRight)}>{t("budget.fxBreakdownClose")}</th>
                  <th className={cn(tableStyles.headCell, tableStyles.headCellRight)}>{t("budget.fxBreakdownRate")}</th>
                  <th className={cn(tableStyles.headCell, tableStyles.headCellRight)}>{t("budget.fxBreakdownCloseCurrency", { currency: reportingCurrency })}</th>
                  <th className={cn(tableStyles.headCell, tableStyles.headCellRight)}>{t("budget.fxBreakdownAdjustmentCurrency", { currency: reportingCurrency })}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.currency} className={tableStyles.row}>
                    <td className={cn(tableStyles.cell, tableStyles.cellMono)}>{row.currency}</td>
                    <td className={cn(tableStyles.cell, tableStyles.cellRight)}><NumericText>{formatNative(row.openNative, numberFormat)}</NumericText></td>
                    <td className={cn(tableStyles.cell, tableStyles.cellRight)}><NumericText>{formatRate(row.openRate, numberFormat)}</NumericText></td>
                    <td className={cn(tableStyles.cell, tableStyles.cellRight)}><NumericText>{formatAmount(row.openReport, numberFormat)}</NumericText></td>
                    <td className={cn(tableStyles.cell, tableStyles.cellRight)}><NumericText>{formatAmount(row.flowReport, numberFormat)}</NumericText></td>
                    <td className={cn(tableStyles.cell, tableStyles.cellRight)}><NumericText>{formatNative(row.closeNative, numberFormat)}</NumericText></td>
                    <td className={cn(tableStyles.cell, tableStyles.cellRight)}><NumericText>{formatRate(row.closeRate, numberFormat)}</NumericText></td>
                    <td className={cn(tableStyles.cell, tableStyles.cellRight)}><NumericText>{formatAmount(row.closeReport, numberFormat)}</NumericText></td>
                    <td className={cn(tableStyles.cell, tableStyles.cellRight, row.fxAdjustReport < 0 ? tableStateStyles.over : "")}><NumericText>{formatFxAmount(row.fxAdjustReport, numberFormat)}</NumericText></td>
                  </tr>
                ))}
                {!loading && rows.length === 0 && (
                  <tr>
                    <td className={tableStyles.cell} colSpan={9} style={{ textAlign: "center", color: "var(--muted)" }}>
                      {t("budget.fxBreakdownEmpty")}
                    </td>
                  </tr>
                )}
              </tbody>
              {rows.length > 0 && (
                <tfoot>
                  <tr className={tableStyles.row} style={{ fontWeight: 600 }}>
                    <td className={tableStyles.cell}>{t("budget.total")}</td>
                    <td className={tableStyles.cell} />
                    <td className={tableStyles.cell} />
                    <td className={cn(tableStyles.cell, tableStyles.cellRight)}><NumericText>{formatAmount(rows.reduce((s, r) => s + r.openReport, 0), numberFormat)}</NumericText></td>
                    <td className={tableStyles.cell} />
                    <td className={tableStyles.cell} />
                    <td className={tableStyles.cell} />
                    <td className={cn(tableStyles.cell, tableStyles.cellRight)}><NumericText>{formatAmount(rows.reduce((s, r) => s + r.closeReport, 0), numberFormat)}</NumericText></td>
                    <td className={cn(tableStyles.cell, tableStyles.cellRight, totalFxAdjust < 0 ? tableStateStyles.over : "")}><NumericText>{formatFxAmount(totalFxAdjust, numberFormat)}</NumericText></td>
                  </tr>
                </tfoot>
              )}
            </table>
          </HorizontalTableScroll>

          {loading && (
            <span className={tableStateStyles.loadingEdge}>{t("common.loading")}</span>
          )}
        </div>
      </div>
    </>
  );
};
