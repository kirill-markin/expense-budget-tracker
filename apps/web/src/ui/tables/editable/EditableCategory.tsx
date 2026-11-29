import { type ReactElement, useRef, useState } from "react";

import { cn } from "@/lib/cn";
import type { LedgerEntry } from "@/server/transactions/getTransactions";

import { useCategoryLabel } from "@/ui/hooks/useCategoryLabel";
import { CellSelectOverlay } from "@/ui/tables/overlays/CellSelectOverlay";
import styles from "@/ui/tables/shared/TableUi.module.css";

type Rect = Readonly<{ top: number; left: number; width: number; height: number }>;

type Props = Readonly<{
  entry: LedgerEntry;
  categories: ReadonlyArray<string>;
  maskClass: string;
  onCategoryChange: (entryId: string, newCategory: string | null, oldCategory: string | null) => void;
}>;

export const EditableCategory = (props: Props): ReactElement => {
  const { entry, categories, maskClass, onCategoryChange } = props;
  const categoryLabel = useCategoryLabel();
  const category = entry.category === "" ? null : entry.category;

  const [open, setOpen] = useState<boolean>(false);
  const [rect, setRect] = useState<Rect | null>(null);
  const cellRef = useRef<HTMLTableCellElement | null>(null);

  const isMasked = maskClass.length > 0;

  const handleClick = (): void => {
    if (cellRef.current === null) return;
    const r = cellRef.current.getBoundingClientRect();
    setRect({ top: r.top, left: r.left, width: r.width, height: r.height });
    setOpen(true);
  };

  const handleSelect = (value: string | null): void => {
    setOpen(false);
    setRect(null);
    if (value === category) return;
    onCategoryChange(entry.entryId, value, entry.category);
  };

  const handleClose = (): void => {
    setOpen(false);
    setRect(null);
  };

  return (
    <td
      ref={cellRef}
      className={cn(styles.cell, !isMasked ? styles.editable : "", !isMasked ? styles.editableSelect : "", maskClass)}
      onClick={isMasked ? undefined : handleClick}
    >
      {category === null ? "\u2014" : categoryLabel(category)}
      {open && rect !== null && (
        <CellSelectOverlay
          options={categories
            .filter((name) => name !== "")
            .map((name) => ({ value: name, label: categoryLabel(name) }))}
          currentValue={category}
          allowEmpty={true}
          rect={rect}
          onSelect={handleSelect}
          onClose={handleClose}
        />
      )}
    </td>
  );
};
