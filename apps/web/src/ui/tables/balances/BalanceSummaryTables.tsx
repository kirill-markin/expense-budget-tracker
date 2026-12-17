"use client";

import {
  type AccountMetadataGroup,
  type AccountMetadataLiquidity,
} from "@expense-budget-tracker/agent-shared";
import { type ReactElement } from "react";
import { useTranslation } from "react-i18next";

import { NumericText } from "@/ui/NumericText";
import { cn } from "@/lib/cn";
import type { NumberFormat } from "@/lib/locale";
import type { CurrencyTotal } from "@/server/balances/getBalancesSummary";
import tableStateStyles from "@/ui/tables/shared/TableStates.module.css";
import { buildUnconvertibleCurrenciesTitle } from "@/ui/tables/shared/unconvertibleTitle";
import { DataTable } from "@/ui/tables/shared/data-table/DataTable";
import type { ColumnDef, SortState } from "@/ui/tables/shared/data-table/types";
import { formatAmount } from "@/ui/tables/shared/format";
import tableStyles from "@/ui/tables/shared/TableUi.module.css";
import { HorizontalTableScroll } from "@/ui/tables/shared/HorizontalTableScroll";
import { ACCOUNT_GROUP_LABEL_KEYS } from "./accountGroupLabels";
import balancesStyles from "./BalancesTable.module.css";
import type { ReportingCurrencyTotals } from "./balancesTableModel";

export type LiquidityTotal = Readonly<{
  liquidity: AccountMetadataLiquidity;
  balance: number;
  balancePositive: number;
  balanceNegative: number;
  accountCount: number;
}>;

export type AccountGroupTotal = Readonly<{
  accountGroup: AccountMetadataGroup;
  balance: number;
  balancePositive: number;
  balanceNegative: number;
  accountCount: number;
}>;

type BalanceSummaryTablesProps = Readonly<{
  sortedTotals: ReadonlyArray<CurrencyTotal>;
  sortedLiquidityTotals: ReadonlyArray<LiquidityTotal>;
  sortedAccountGroupTotals: ReadonlyArray<AccountGroupTotal>;
  totalsSort: SortState;
  onTotalsSort: (sortKey: string) => void;
  liquiditySort: SortState;
  onLiquiditySort: (sortKey: string) => void;
  accountGroupSort: SortState;
  onAccountGroupSort: (sortKey: string) => void;
  reportingCurrency: string;
  numberFormat: NumberFormat;
  maskClass: string;
  reportingCurrencyTotals: ReportingCurrencyTotals;
}>;

export const BalanceSummaryTables = (props: BalanceSummaryTablesProps): ReactElement => {
  const {
    sortedTotals,
    sortedLiquidityTotals,
    sortedAccountGroupTotals,
    totalsSort,
    onTotalsSort,
    liquiditySort,
    onLiquiditySort,
    accountGroupSort,
    onAccountGroupSort,
    reportingCurrency,
    numberFormat,
    maskClass,
    reportingCurrencyTotals,
  } = props;
  const { t } = useTranslation();
  const formatUnconvertibleReason = (currencies: string): string =>
    t("common.unconvertibleReason", { currencies });
  const getAccountGroupLabel = (accountGroup: AccountMetadataGroup): string =>
    t(ACCOUNT_GROUP_LABEL_KEYS[accountGroup]);

  const totalsColumns: ReadonlyArray<ColumnDef<CurrencyTotal>> = [
    {
      key: "currency",
      header: t("table.currency"),
      renderCell: (row: CurrencyTotal): ReactElement => (
        <td key="currency" className={cn(tableStyles.cell, maskClass)}>{row.currency}</td>
      ),
      rightAlign: false,
      sortKey: "currency",
    },
    {
      key: "balancePositive",
      header: t("balances.totalPlus"),
      renderCell: (row: CurrencyTotal): ReactElement => (
        <td key="balancePositive" className={cn(tableStyles.cell, tableStyles.cellRight, maskClass)}><NumericText>{formatAmount(row.balancePositive, numberFormat)}</NumericText></td>
      ),
      rightAlign: true,
      sortKey: "balancePositive",
    },
    {
      key: "balanceNegative",
      header: t("balances.totalMinus"),
      renderCell: (row: CurrencyTotal): ReactElement => (
        <td key="balanceNegative" className={cn(tableStyles.cell, tableStyles.cellRight, maskClass)}><NumericText>{formatAmount(row.balanceNegative, numberFormat)}</NumericText></td>
      ),
      rightAlign: true,
      sortKey: "balanceNegative",
    },
    {
      key: "balance",
      header: t("balances.balance"),
      renderCell: (row: CurrencyTotal): ReactElement => (
        <td key="balance" className={cn(tableStyles.cell, tableStyles.cellRight, maskClass)}><NumericText>{formatAmount(row.balance, numberFormat)}</NumericText></td>
      ),
      rightAlign: true,
      sortKey: "balance",
    },
    {
      key: "balanceReport",
      header: t("balances.equivalent", { currency: reportingCurrency }),
      renderCell: (row: CurrencyTotal): ReactElement => (
        <td
          key="balanceReport"
          className={cn(tableStyles.cell, tableStyles.cellRight, maskClass, row.hasUnconvertible ? tableStateStyles.warning : "")}
          title={maskClass === ""
            ? (buildUnconvertibleCurrenciesTitle(row.unconvertibleCurrencies, formatUnconvertibleReason) ?? undefined)
            : undefined}
        >
          <NumericText>{row.balanceReport !== null ? formatAmount(row.balanceReport, numberFormat) : "\u2014"}</NumericText>
        </td>
      ),
      rightAlign: true,
      sortKey: "balanceReport",
    },
  ];

  const totalsFooterRows: ReadonlyArray<ReactElement> = [
    <tr key="total" className={cn(tableStyles.row, tableStyles.rowTotal)}>
      <td className={cn(tableStyles.cell, tableStyles.cellBold)}>{t("balances.total", { currency: reportingCurrency })}</td>
      <td className={cn(tableStyles.cell, tableStyles.cellRight, tableStyles.cellBold, maskClass)}>
        <NumericText>{reportingCurrencyTotals.balancePositive !== null ? formatAmount(reportingCurrencyTotals.balancePositive, numberFormat) : "\u2014"}</NumericText>
      </td>
      <td className={cn(tableStyles.cell, tableStyles.cellRight, tableStyles.cellBold, maskClass)}>
        <NumericText>{reportingCurrencyTotals.balanceNegative !== null ? formatAmount(reportingCurrencyTotals.balanceNegative, numberFormat) : "\u2014"}</NumericText>
      </td>
      <td className={tableStyles.cell} />
      <td className={cn(tableStyles.cell, tableStyles.cellRight, tableStyles.cellBold, maskClass)}>
        <NumericText>{reportingCurrencyTotals.balance !== null ? formatAmount(reportingCurrencyTotals.balance, numberFormat) : "\u2014"}</NumericText>
      </td>
    </tr>,
  ];

  const liquidityColumns: ReadonlyArray<ColumnDef<LiquidityTotal>> = [
    {
      key: "liquidity",
      header: t("balances.liquidity"),
      renderCell: (row: LiquidityTotal): ReactElement => (
        <td key="liquidity" className={cn(tableStyles.cell, maskClass)}>{row.liquidity}</td>
      ),
      rightAlign: false,
      sortKey: "liquidity",
    },
    {
      key: "balancePositive",
      header: t("balances.totalPlus"),
      renderCell: (row: LiquidityTotal): ReactElement => (
        <td key="balancePositive" className={cn(tableStyles.cell, tableStyles.cellRight, maskClass)}><NumericText>{formatAmount(row.balancePositive, numberFormat)}</NumericText></td>
      ),
      rightAlign: true,
      sortKey: "balancePositive",
    },
    {
      key: "balanceNegative",
      header: t("balances.totalMinus"),
      renderCell: (row: LiquidityTotal): ReactElement => (
        <td key="balanceNegative" className={cn(tableStyles.cell, tableStyles.cellRight, maskClass)}><NumericText>{formatAmount(row.balanceNegative, numberFormat)}</NumericText></td>
      ),
      rightAlign: true,
      sortKey: "balanceNegative",
    },
    {
      key: "balance",
      header: t("balances.balance"),
      renderCell: (row: LiquidityTotal): ReactElement => (
        <td key="balance" className={cn(tableStyles.cell, tableStyles.cellRight, maskClass)}><NumericText>{formatAmount(row.balance, numberFormat)}</NumericText></td>
      ),
      rightAlign: true,
      sortKey: "balance",
    },
    {
      key: "accountCount",
      header: t("balances.accountCount"),
      renderCell: (row: LiquidityTotal): ReactElement => (
        <td key="accountCount" className={cn(tableStyles.cell, tableStyles.cellRight, maskClass)}>{row.accountCount}</td>
      ),
      rightAlign: true,
      sortKey: "accountCount",
    },
  ];

  const liquidityFooterRows: ReadonlyArray<ReactElement> = [
    <tr key="total" className={cn(tableStyles.row, tableStyles.rowTotal)}>
      <td className={cn(tableStyles.cell, tableStyles.cellBold)}>{t("balances.total", { currency: reportingCurrency })}</td>
      <td className={cn(tableStyles.cell, tableStyles.cellRight, tableStyles.cellBold, maskClass)}>
        <NumericText>{reportingCurrencyTotals.balancePositive !== null ? formatAmount(reportingCurrencyTotals.balancePositive, numberFormat) : "\u2014"}</NumericText>
      </td>
      <td className={cn(tableStyles.cell, tableStyles.cellRight, tableStyles.cellBold, maskClass)}>
        <NumericText>{reportingCurrencyTotals.balanceNegative !== null ? formatAmount(reportingCurrencyTotals.balanceNegative, numberFormat) : "\u2014"}</NumericText>
      </td>
      <td className={cn(tableStyles.cell, tableStyles.cellRight, tableStyles.cellBold, maskClass)}>
        <NumericText>{reportingCurrencyTotals.balance !== null ? formatAmount(reportingCurrencyTotals.balance, numberFormat) : "\u2014"}</NumericText>
      </td>
      <td className={tableStyles.cell} />
    </tr>,
  ];

  const accountGroupColumns: ReadonlyArray<ColumnDef<AccountGroupTotal>> = [
    {
      key: "accountGroup",
      header: t("balances.accountGroup"),
      renderCell: (row: AccountGroupTotal): ReactElement => (
        <td key="accountGroup" className={cn(tableStyles.cell, maskClass)}>{getAccountGroupLabel(row.accountGroup)}</td>
      ),
      rightAlign: false,
      sortKey: "accountGroup",
    },
    {
      key: "balancePositive",
      header: t("balances.totalPlus"),
      renderCell: (row: AccountGroupTotal): ReactElement => (
        <td key="balancePositive" className={cn(tableStyles.cell, tableStyles.cellRight, maskClass)}><NumericText>{formatAmount(row.balancePositive, numberFormat)}</NumericText></td>
      ),
      rightAlign: true,
      sortKey: "balancePositive",
    },
    {
      key: "balanceNegative",
      header: t("balances.totalMinus"),
      renderCell: (row: AccountGroupTotal): ReactElement => (
        <td key="balanceNegative" className={cn(tableStyles.cell, tableStyles.cellRight, maskClass)}><NumericText>{formatAmount(row.balanceNegative, numberFormat)}</NumericText></td>
      ),
      rightAlign: true,
      sortKey: "balanceNegative",
    },
    {
      key: "balance",
      header: t("balances.balance"),
      renderCell: (row: AccountGroupTotal): ReactElement => (
        <td key="balance" className={cn(tableStyles.cell, tableStyles.cellRight, maskClass)}><NumericText>{formatAmount(row.balance, numberFormat)}</NumericText></td>
      ),
      rightAlign: true,
      sortKey: "balance",
    },
    {
      key: "accountCount",
      header: t("balances.accountCount"),
      renderCell: (row: AccountGroupTotal): ReactElement => (
        <td key="accountCount" className={cn(tableStyles.cell, tableStyles.cellRight, maskClass)}>{row.accountCount}</td>
      ),
      rightAlign: true,
      sortKey: "accountCount",
    },
  ];

  const accountGroupFooterRows: ReadonlyArray<ReactElement> = [
    <tr key="total" className={cn(tableStyles.row, tableStyles.rowTotal)}>
      <td className={cn(tableStyles.cell, tableStyles.cellBold)}>{t("balances.total", { currency: reportingCurrency })}</td>
      <td className={cn(tableStyles.cell, tableStyles.cellRight, tableStyles.cellBold, maskClass)}>
        <NumericText>{reportingCurrencyTotals.balancePositive !== null ? formatAmount(reportingCurrencyTotals.balancePositive, numberFormat) : "\u2014"}</NumericText>
      </td>
      <td className={cn(tableStyles.cell, tableStyles.cellRight, tableStyles.cellBold, maskClass)}>
        <NumericText>{reportingCurrencyTotals.balanceNegative !== null ? formatAmount(reportingCurrencyTotals.balanceNegative, numberFormat) : "\u2014"}</NumericText>
      </td>
      <td className={cn(tableStyles.cell, tableStyles.cellRight, tableStyles.cellBold, maskClass)}>
        <NumericText>{reportingCurrencyTotals.balance !== null ? formatAmount(reportingCurrencyTotals.balance, numberFormat) : "\u2014"}</NumericText>
      </td>
      <td className={tableStyles.cell} />
    </tr>,
  ];

  return (
    <>
      <h2 className={balancesStyles.sectionTitle}>{t("balances.byCurrency")}</h2>
      <HorizontalTableScroll stickyFirstColumn className={balancesStyles.summaryScroll}>
        <DataTable<CurrencyTotal>
          columns={totalsColumns}
          rows={sortedTotals}
          rowKey={(row) => row.currency}
          sort={totalsSort}
          onSort={onTotalsSort}
          emptyMessage={t("balances.noCurrencyTotals")}
          loading={false}
          loadingMore={false}
          sentinelRef={null}
          footerRows={totalsFooterRows}
        />
      </HorizontalTableScroll>

      <h2 className={balancesStyles.sectionTitle}>{t("balances.byLiquidity")}</h2>
      <HorizontalTableScroll stickyFirstColumn className={balancesStyles.summaryScroll}>
        <DataTable<LiquidityTotal>
          columns={liquidityColumns}
          rows={sortedLiquidityTotals}
          rowKey={(row) => row.liquidity}
          sort={liquiditySort}
          onSort={onLiquiditySort}
          emptyMessage={t("balances.noLiquidityData")}
          loading={false}
          loadingMore={false}
          sentinelRef={null}
          footerRows={liquidityFooterRows}
        />
      </HorizontalTableScroll>

      <h2 className={balancesStyles.sectionTitle}>{t("balances.byAccountGroup")}</h2>
      <HorizontalTableScroll stickyFirstColumn className={balancesStyles.summaryScroll}>
        <DataTable<AccountGroupTotal>
          columns={accountGroupColumns}
          rows={sortedAccountGroupTotals}
          rowKey={(row) => row.accountGroup}
          sort={accountGroupSort}
          onSort={onAccountGroupSort}
          emptyMessage={t("balances.noAccountGroupData")}
          loading={false}
          loadingMore={false}
          sentinelRef={null}
          footerRows={accountGroupFooterRows}
        />
      </HorizontalTableScroll>
    </>
  );
};
