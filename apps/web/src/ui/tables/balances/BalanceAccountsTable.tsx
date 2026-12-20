"use client";

import {
  ACCOUNT_METADATA_ACCOUNT_TYPE_VALUES,
  ACCOUNT_METADATA_GROUP_VALUES,
  ACCOUNT_METADATA_LIQUIDITY_VALUES,
  type AccountMetadataAccountType,
  type AccountMetadataGroup,
  type AccountMetadataLiquidity,
  isAccountMetadataAccountType,
  isAccountMetadataGroup,
  isAccountMetadataLiquidity,
} from "@expense-budget-tracker/agent-shared";
import { type Dispatch, type ReactElement, type SetStateAction } from "react";
import { useCallback, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";

import { NumericText } from "@/ui/NumericText";
import { cn } from "@/lib/cn";
import { reportBrowserDataRequestError } from "@/lib/sentryBrowser";
import { UTC_TIMEZONE } from "@/lib/timezone";
import controlsStyles from "@/ui/Controls.module.css";
import { useFilteredMode } from "@/ui/FilteredModeProvider";
import { useFormat } from "@/ui/FormatProvider";
import { useCopyToast } from "@/ui/hooks/useCopyToast";
import { CellSelectOverlay } from "@/ui/tables/overlays/CellSelectOverlay";
import { DataTable } from "@/ui/tables/shared/data-table/DataTable";
import type { ColumnDef, SortState } from "@/ui/tables/shared/data-table/types";
import { formatAmount } from "@/ui/tables/shared/format";
import tableStyles from "@/ui/tables/shared/TableUi.module.css";
import { HorizontalTableScroll } from "@/ui/tables/shared/HorizontalTableScroll";

import type { AccountRow } from "@/server/balances/getBalancesSummary";

import balancesStyles from "./BalancesTable.module.css";
import {
  saveAccountGroup,
  saveAccountMetadata,
  withAccountGroup,
  withAccountLiquidity,
  withAccountType,
} from "./balancesTableApi";
import { ACCOUNT_GROUP_LABEL_KEYS } from "./accountGroupLabels";
import { formatDaysAgoLabel, getDaysAgoValue } from "./balancesTableDaysAgo";

type Props = Readonly<{
  accounts: ReadonlyArray<AccountRow>;
  referenceTime: Date;
  accountsSort: SortState;
  onAccountsSort: (sortKey: string) => void;
  showInactive: boolean;
  setShowInactive: Dispatch<SetStateAction<boolean>>;
  inactiveCount: number;
  reportingCurrency: string;
  setLocalAccounts: Dispatch<SetStateAction<ReadonlyArray<AccountRow>>>;
  setSaveError: Dispatch<SetStateAction<string | null>>;
}>;

type Rect = Readonly<{ top: number; left: number; width: number; height: number }>;
type AccountHint = "accounts" | "lastTransaction" | "status";

const LIQUIDITY_OPTIONS: ReadonlyArray<string> = ACCOUNT_METADATA_LIQUIDITY_VALUES;
const ACCOUNT_TYPE_LABEL_KEYS: Readonly<Record<AccountMetadataAccountType, string>> = {
  personal: "balances.accountTypePersonal",
  business: "balances.accountTypeBusiness",
};

const subscribeToTimezone = (): (() => void) => () => {};
const getServerTimezone = (): string => UTC_TIMEZONE;
const getBrowserTimezone = (): undefined => undefined;

const formatDate = (isoString: string, timeZone: string | undefined): string => {
  const date = new Date(isoString);
  return date.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone });
};

export const BalanceAccountsTable = (props: Props): ReactElement => {
  const {
    accounts,
    referenceTime,
    accountsSort,
    onAccountsSort,
    showInactive,
    setShowInactive,
    inactiveCount,
    reportingCurrency,
    setLocalAccounts,
    setSaveError,
  } = props;
  const { effectiveAllowlist } = useFilteredMode();
  const { numberFormat } = useFormat();
  const { t } = useTranslation();
  const timeZone = useSyncExternalStore(subscribeToTimezone, getBrowserTimezone, getServerTimezone);
  const { toastMessage, copyToClipboard } = useCopyToast();
  const maskClass = effectiveAllowlist !== null ? " data-masked" : "";
  const isMasked = effectiveAllowlist !== null;

  const [openHint, setOpenHint] = useState<AccountHint | null>(null);
  const lastTxInfoOpen = openHint === "lastTransaction";
  const statusInfoOpen = openHint === "status";
  const overdueInfoOpen = openHint === "accounts";

  const toggleHint = (hint: AccountHint): void => {
    setOpenHint((current) => current === hint ? null : hint);
  };

  const [liquidityOpen, setLiquidityOpen] = useState<string | null>(null);
  const [liquidityRect, setLiquidityRect] = useState<Rect | null>(null);
  const liquidityCellRefs = useRef<Map<string, HTMLTableCellElement>>(new Map());
  const [accountTypeOpen, setAccountTypeOpen] = useState<string | null>(null);
  const [accountTypeRect, setAccountTypeRect] = useState<Rect | null>(null);
  const accountTypeCellRefs = useRef<Map<string, HTMLTableCellElement>>(new Map());
  const [accountGroupOpen, setAccountGroupOpen] = useState<string | null>(null);
  const [accountGroupRect, setAccountGroupRect] = useState<Rect | null>(null);
  const accountGroupCellRefs = useRef<Map<string, HTMLTableCellElement>>(new Map());

  const getAccountGroupLabel = (accountGroup: AccountMetadataGroup): string =>
    t(ACCOUNT_GROUP_LABEL_KEYS[accountGroup]);

  const handleLiquidityClick = useCallback((accountId: string): void => {
    const cell = liquidityCellRefs.current.get(accountId);
    if (cell === undefined) return;
    const r = cell.getBoundingClientRect();
    setAccountTypeOpen(null);
    setAccountTypeRect(null);
    setAccountGroupOpen(null);
    setAccountGroupRect(null);
    setLiquidityRect({ top: r.top, left: r.left, width: r.width, height: r.height });
    setLiquidityOpen(accountId);
  }, []);

  const handleLiquiditySelect = useCallback((accountId: string, oldLiquidity: AccountMetadataLiquidity, accountType: AccountMetadataAccountType, value: string | null): void => {
    setLiquidityOpen(null);
    setLiquidityRect(null);
    if (value === null || value === oldLiquidity) return;
    if (!isAccountMetadataLiquidity(value)) {
      setSaveError(t("balances.invalidLiquidity", { value }));
      return;
    }

    setLocalAccounts((prev) => withAccountLiquidity(prev, accountId, value));
    setSaveError(null);

    saveAccountMetadata(accountId, value, accountType).catch((err: unknown) => {
      setLocalAccounts((prev) => withAccountLiquidity(prev, accountId, oldLiquidity));
      reportBrowserDataRequestError("web.balances.account_metadata_save_failed", err);
      setSaveError(err instanceof Error ? err.message : String(err));
    });
  }, [setLocalAccounts, setSaveError, t]);

  const handleLiquidityClose = useCallback((): void => {
    setLiquidityOpen(null);
    setLiquidityRect(null);
  }, []);

  const handleAccountTypeClick = useCallback((accountId: string): void => {
    const cell = accountTypeCellRefs.current.get(accountId);
    if (cell === undefined) return;
    const r = cell.getBoundingClientRect();
    setLiquidityOpen(null);
    setLiquidityRect(null);
    setAccountGroupOpen(null);
    setAccountGroupRect(null);
    setAccountTypeRect({ top: r.top, left: r.left, width: r.width, height: r.height });
    setAccountTypeOpen(accountId);
  }, []);

  const handleAccountTypeSelect = useCallback((accountId: string, liquidity: AccountMetadataLiquidity, oldAccountType: AccountMetadataAccountType, value: string | null): void => {
    setAccountTypeOpen(null);
    setAccountTypeRect(null);
    if (value === null || value === oldAccountType) return;
    if (!isAccountMetadataAccountType(value)) {
      setSaveError(t("balances.invalidAccountType", { value }));
      return;
    }

    setLocalAccounts((prev) => withAccountType(prev, accountId, value));
    setSaveError(null);

    saveAccountMetadata(accountId, liquidity, value).catch((err: unknown) => {
      setLocalAccounts((prev) => withAccountType(prev, accountId, oldAccountType));
      reportBrowserDataRequestError("web.balances.account_metadata_save_failed", err);
      setSaveError(err instanceof Error ? err.message : String(err));
    });
  }, [setLocalAccounts, setSaveError, t]);

  const handleAccountTypeClose = useCallback((): void => {
    setAccountTypeOpen(null);
    setAccountTypeRect(null);
  }, []);

  const handleAccountGroupClick = useCallback((accountId: string): void => {
    const cell = accountGroupCellRefs.current.get(accountId);
    if (cell === undefined) return;
    const r = cell.getBoundingClientRect();
    setLiquidityOpen(null);
    setLiquidityRect(null);
    setAccountTypeOpen(null);
    setAccountTypeRect(null);
    setAccountGroupRect({ top: r.top, left: r.left, width: r.width, height: r.height });
    setAccountGroupOpen(accountId);
  }, []);

  const handleAccountGroupSelect = useCallback((accountId: string, oldAccountGroup: AccountMetadataGroup, value: string | null): void => {
    setAccountGroupOpen(null);
    setAccountGroupRect(null);
    if (value === null || value === oldAccountGroup) return;
    if (!isAccountMetadataGroup(value)) {
      setSaveError(t("balances.invalidAccountGroup", { value }));
      return;
    }

    setLocalAccounts((prev) => withAccountGroup(prev, accountId, value));
    setSaveError(null);

    saveAccountGroup(accountId, value).catch((err: unknown) => {
      setLocalAccounts((prev) => withAccountGroup(prev, accountId, oldAccountGroup));
      reportBrowserDataRequestError("web.balances.account_group_save_failed", err);
      setSaveError(err instanceof Error ? err.message : String(err));
    });
  }, [setLocalAccounts, setSaveError, t]);

  const handleAccountGroupClose = useCallback((): void => {
    setAccountGroupOpen(null);
    setAccountGroupRect(null);
  }, []);

  const accountsColumns: ReadonlyArray<ColumnDef<AccountRow>> = [
    {
      key: "accountId",
      header: t("table.account"),
      renderCell: (a: AccountRow): ReactElement => (
        <td key="accountId" className={cn(tableStyles.cell, tableStyles.cellMono, "copyable-cell", maskClass)} onClick={() => copyToClipboard(a.accountId)}>
          {a.accountId}
        </td>
      ),
      rightAlign: false,
      sortKey: "accountId",
    },
    {
      key: "currency",
      header: t("table.currency"),
      renderCell: (a: AccountRow): ReactElement => (
        <td key="currency" className={cn(tableStyles.cell, maskClass)}>{a.currency}</td>
      ),
      rightAlign: false,
      sortKey: "currency",
    },
    {
      key: "liquidity",
      header: t("balances.liquidity"),
      renderCell: (a: AccountRow): ReactElement => (
        <td
          key="liquidity"
          ref={(el) => {
            if (el !== null) liquidityCellRefs.current.set(a.accountId, el);
            else liquidityCellRefs.current.delete(a.accountId);
          }}
          className={cn(tableStyles.cell, !isMasked ? tableStyles.editable : "", !isMasked ? tableStyles.editableSelect : "", maskClass)}
          onClick={isMasked ? undefined : () => handleLiquidityClick(a.accountId)}
        >
          {a.liquidity}
          {liquidityOpen === a.accountId && liquidityRect !== null && (
            <CellSelectOverlay
              options={LIQUIDITY_OPTIONS.map((value) => ({ value, label: value }))}
              currentValue={a.liquidity}
              allowEmpty={false}
              rect={liquidityRect}
              onSelect={(value) => handleLiquiditySelect(a.accountId, a.liquidity, a.accountType, value)}
              onClose={handleLiquidityClose}
            />
          )}
        </td>
      ),
      rightAlign: false,
      sortKey: "liquidity",
    },
    {
      key: "accountType",
      header: t("balances.accountType"),
      renderCell: (a: AccountRow): ReactElement => (
        <td
          key="accountType"
          ref={(el) => {
            if (el !== null) accountTypeCellRefs.current.set(a.accountId, el);
            else accountTypeCellRefs.current.delete(a.accountId);
          }}
          className={cn(tableStyles.cell, !isMasked ? tableStyles.editable : "", !isMasked ? tableStyles.editableSelect : "", maskClass)}
          onClick={isMasked ? undefined : () => handleAccountTypeClick(a.accountId)}
        >
          {t(ACCOUNT_TYPE_LABEL_KEYS[a.accountType])}
          {accountTypeOpen === a.accountId && accountTypeRect !== null && (
            <CellSelectOverlay
              options={ACCOUNT_METADATA_ACCOUNT_TYPE_VALUES.map((value) => ({ value, label: t(ACCOUNT_TYPE_LABEL_KEYS[value]) }))}
              currentValue={a.accountType}
              allowEmpty={false}
              rect={accountTypeRect}
              onSelect={(value) => handleAccountTypeSelect(a.accountId, a.liquidity, a.accountType, value)}
              onClose={handleAccountTypeClose}
            />
          )}
        </td>
      ),
      rightAlign: false,
      sortKey: "accountType",
    },
    {
      key: "accountGroup",
      header: t("balances.accountGroup"),
      renderCell: (a: AccountRow): ReactElement => (
        <td
          key="accountGroup"
          ref={(el) => {
            if (el !== null) accountGroupCellRefs.current.set(a.accountId, el);
            else accountGroupCellRefs.current.delete(a.accountId);
          }}
          className={cn(tableStyles.cell, !isMasked ? tableStyles.editable : "", !isMasked ? tableStyles.editableSelect : "", maskClass)}
          onClick={isMasked ? undefined : () => handleAccountGroupClick(a.accountId)}
        >
          {getAccountGroupLabel(a.accountGroup)}
          {accountGroupOpen === a.accountId && accountGroupRect !== null && (
            <CellSelectOverlay
              options={ACCOUNT_METADATA_GROUP_VALUES.map((value) => ({ value, label: getAccountGroupLabel(value) }))}
              currentValue={a.accountGroup}
              allowEmpty={false}
              rect={accountGroupRect}
              onSelect={(value) => handleAccountGroupSelect(a.accountId, a.accountGroup, value)}
              onClose={handleAccountGroupClose}
            />
          )}
        </td>
      ),
      rightAlign: false,
      sortKey: "accountGroup",
    },
    {
      key: "balance",
      header: t("balances.balance"),
      renderCell: (a: AccountRow): ReactElement => (
        <td key="balance" className={cn(tableStyles.cell, tableStyles.cellRight, maskClass)}><NumericText>{formatAmount(a.balance, numberFormat)}</NumericText></td>
      ),
      rightAlign: true,
      sortKey: "balance",
    },
    {
      key: "balanceReport",
      header: t("balances.balanceCurrency", { currency: reportingCurrency }),
      renderCell: (a: AccountRow): ReactElement => (
        <td key="balanceReport" className={cn(tableStyles.cell, tableStyles.cellRight, maskClass)}>
          <NumericText>{a.balanceReport !== null ? formatAmount(a.balanceReport, numberFormat) : "\u2014"}</NumericText>
        </td>
      ),
      rightAlign: true,
      sortKey: "balanceReport",
    },
    {
      key: "lastTransactionTs",
      header: (
        <span className={balancesStyles.infoAnchor}>
          {t("balances.lastTransaction")}
          <button
            type="button"
            className={balancesStyles.infoIcon}
            aria-label={`${t("balances.lastTransaction")} — ${t("balances.moreInfo")}`}
            aria-expanded={lastTxInfoOpen}
            onClick={(e) => { e.stopPropagation(); toggleHint("lastTransaction"); }}
          >
            &#9432;
          </button>
          {lastTxInfoOpen && (
            <span className={balancesStyles.infoPopup} onClick={(e) => e.stopPropagation()}>
              {t("balances.lastTransactionInfo")}
            </span>
          )}
        </span>
      ),
      renderCell: (a: AccountRow): ReactElement => {
        const isStale = a.overdue && a.status === "active";
        return (
          <td key="lastTx" className={cn(tableStyles.cell, maskClass, isStale ? balancesStyles.stale : "")}>
            {a.lastTransactionTs !== null ? formatDate(a.lastTransactionTs, timeZone) : "\u2014"}
          </td>
        );
      },
      rightAlign: false,
      sortKey: "lastTransactionTs",
    },
    {
      key: "daysAgo",
      header: t("balances.daysAgo"),
      renderCell: (a: AccountRow): ReactElement => {
        const days = a.lastTransactionTs !== null ? getDaysAgoValue(a.lastTransactionTs, referenceTime) : null;
        const isStale = a.overdue && a.status === "active";
        return (
          <td key="daysAgo" className={cn(tableStyles.cell, maskClass, isStale ? balancesStyles.stale : "")}>
            {days !== null ? formatDaysAgoLabel(days, t) : "\u2014"}
          </td>
        );
      },
      rightAlign: false,
      sortKey: "daysAgo",
    },
    {
      key: "status",
      header: (
        <span className={balancesStyles.infoAnchor}>
          {t("balances.status")}
          <button
            type="button"
            className={balancesStyles.infoIcon}
            aria-label={`${t("balances.status")} — ${t("balances.moreInfo")}`}
            aria-expanded={statusInfoOpen}
            onClick={(e) => { e.stopPropagation(); toggleHint("status"); }}
          >
            &#9432;
          </button>
          {statusInfoOpen && (
            <span className={balancesStyles.infoPopup} onClick={(e) => e.stopPropagation()}>
              {t("balances.statusInfo")}
            </span>
          )}
        </span>
      ),
      renderCell: (a: AccountRow): ReactElement => {
        const isInactive = a.status === "inactive";
        return (
          <td key="status" className={cn(tableStyles.cell, maskClass, isInactive ? balancesStyles.statusInactive : "")}>
            {t(isInactive ? "balances.statusInactive" : "balances.statusActive")}
          </td>
        );
      },
      rightAlign: false,
      sortKey: "status",
    },
    {
      key: "freshness",
      header: t("balances.freshness"),
      renderCell: (a: AccountRow): ReactElement => {
        const isStale = a.overdue && a.status === "active";
        return (
          <td key="freshness" className={cn(tableStyles.cell, maskClass, isStale ? balancesStyles.stale : "")}>{isStale ? t("balances.freshnessOverdue") : "\u2014"}</td>
        );
      },
      rightAlign: false,
      sortKey: "freshness",
    },
  ];

  const accountRowClassName = (a: AccountRow): string => {
    return cn(tableStyles.row, a.status === "inactive" ? balancesStyles.rowInactive : "");
  };

  return (
    <>
      <h2 className={balancesStyles.sectionTitle}>
        {t("balances.accounts")}
        <button
          type="button"
          className={balancesStyles.infoIcon}
          aria-label={`${t("balances.accounts")} — ${t("balances.moreInfo")}`}
          aria-expanded={overdueInfoOpen}
          onClick={() => toggleHint("accounts")}
        >
          &#9432;
        </button>
      </h2>
      {overdueInfoOpen && (
        <div className={balancesStyles.accountsInfo}>
          {t("balances.overdueInfo")}
        </div>
      )}
      <HorizontalTableScroll stickyFirstColumn>
        <DataTable<AccountRow>
          columns={accountsColumns}
          rows={accounts}
          rowKey={(a) => a.accountId}
          sort={accountsSort}
          onSort={onAccountsSort}
          emptyMessage={t("balances.noAccountData")}
          loading={false}
          loadingMore={false}
          sentinelRef={null}
          rowClassName={accountRowClassName}
        />
      </HorizontalTableScroll>
      {inactiveCount > 0 && (
        <button
          className={controlsStyles.segment}
          type="button"
          onClick={() => setShowInactive((current) => !current)}
        >
          {showInactive
            ? t("balances.hideInactive", { count: inactiveCount })
            : t("balances.showInactive", { count: inactiveCount })}
        </button>
      )}
      {toastMessage !== null && <div className="copy-toast">{toastMessage}</div>}
    </>
  );
};
