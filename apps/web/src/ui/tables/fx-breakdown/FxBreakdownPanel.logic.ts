type FxAdjustSummaryRow = Readonly<{
  fxAdjustReport: number;
}>;

export const sumFxAdjustReport = (rows: ReadonlyArray<FxAdjustSummaryRow>): number =>
  rows.reduce((sum, row) => sum + row.fxAdjustReport, 0);
