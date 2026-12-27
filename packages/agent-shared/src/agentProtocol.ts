/**
 * Shared Expenses agent protocol text. Every agent surface composes its own
 * instructions from these constants instead of keeping a private copy.
 */
import {
  ALLOWED_SQL_FUNCTION_NAMES,
  MAX_SQL_MUTATION_ROWS,
  MAX_SQL_RETURNED_ROWS,
  MAX_SQL_ROWS,
} from "./sql-policy.js";

const ALLOWED_SQL_FUNCTIONS_TEXT = ALLOWED_SQL_FUNCTION_NAMES
  .map((name) => name.toUpperCase())
  .join(", ");

export const SQL_DIALECT_GUIDE = `## Restricted SQL dialect

Restricted SQL accepts SELECT, WITH, INSERT, UPDATE, and DELETE. Send one statement per call unless the entrypoint you use documents semicolon-separated scripts.
Relation operations: ledger_entries, budget_lines, budget_adjustments, workspace_settings, and account_metadata support SELECT and, under existing write-approval rules, INSERT, UPDATE, and DELETE; the derived accounts view and the global worker-owned fx_rates_raw and fx_rates_daily relations are SELECT-only. Only allowlisted relations are reachable; internal and security-related relations are blocked.
Only these function calls are supported: ${ALLOWED_SQL_FUNCTIONS_TEXT}. Every other function is blocked, including gen_random_uuid, set_config, and workspace or auth helper functions.
Window functions over the allowlisted names work with OVER (PARTITION BY ... ORDER BY ...) and an optional frame, aggregates accept FILTER (WHERE ...), and the keyword call forms EXTRACT(field FROM value), SUBSTRING(value FROM start FOR count), TRIM(BOTH chars FROM value), and POSITION(needle IN haystack) are supported.
DISTINCT ON, named WINDOW clauses, GROUP BY ROLLUP, CUBE and GROUPING SETS, WITHIN GROUP ordered-set aggregates, alias column lists on a FROM source, such as FROM (...) AS v(a, b), and parenthesized table lists such as FROM a, (b) are not supported: rank rows with ROW_NUMBER() OVER (...) and keep rn = 1 instead of DISTINCT ON, repeat a named window inline in every OVER (...), run one statement per grouping level, compute ordered-set aggregates outside SQL, name a VALUES or subquery source with a bare AS v and read a VALUES source as v.column1, v.column2 and so on or give a subquery source its names in its own select list, such as SELECT a AS x, b AS y, and read v.x, v.y, and reference each relation directly in the source list or use a parenthesized subquery such as FROM (SELECT ...) alias instead of a parenthesized table list.
Prefer ILIKE over LOWER(...) for case-insensitive text matching.
Prefer explicit date literals calculated before running SQL, and filter with closed-open ranges: ts >= start date and ts < exclusive end date. Never write NOW() into a stored value such as ledger_entries.ts; calculate an explicit literal for every value you insert or update.
Use regular single-quoted literals and double an embedded apostrophe, for example 'customer''s'. Dollar-quoted strings and E'...' escape strings are not supported.
ON CONFLICT is not supported. Read first, then run an explicit INSERT when the row is missing or an explicit UPDATE when the row already exists.
INSERT statements must set workspace_id explicitly; read it from workspace_settings first.
A SELECT returns at most ${MAX_SQL_ROWS} rows per statement, some entrypoints additionally apply one shared ${MAX_SQL_RETURNED_ROWS}-row returned-row budget across all statements of a single call that SELECT rows and mutation RETURNING rows both consume, and a mutation may affect at most ${MAX_SQL_MUTATION_ROWS} rows per call, so split larger changes into sequential calls.
Every result is JSON with an ok flag; when ok is false, read the error message and fix the statement before retrying. Before treating a result set as complete, compare returnedRowCount with totalRowCount and check truncated, and narrow the query when the result was capped.`;

// Exported because the REST discovery response composes a shorter write excerpt from this section and WRITE_APPROVAL_GUIDE.
export const WRITE_PROTOCOL_INTRO_GUIDE = `## Writing data

Before any write (INSERT, UPDATE, DELETE), describe the exact changes you plan to make and wait for the user's explicit approval. Reads (SELECT) never need approval.
Treat this protocol as session-scoped, not message-scoped. If you already completed a step earlier in the same session and nothing relevant changed, reuse those results instead of repeating the same calls. Repeat a step only when the user provided new data that affects it, a previous result was interrupted or marked unknown, or the database may have changed after a write.`;

const WRITE_DISCOVERY_GUIDE = `### Discovery before writing

Get the existing accounts: SELECT account_id, currency FROM accounts ORDER BY account_id
Read recent entries for the affected accounts, starting from the earliest date in the user's data. This gives category and counterparty context and reveals duplicates. Exclude rows with matching ts, account_id, amount and counterparty and keep the existing rows available for transfer matching. When a posted charge may settle a reservation, check nearby dates, including before the statement starts. If they match, propose updating the earlier row.
Categories are free-form text and each user defines their own, so discover them and reuse existing names exactly, case-sensitive:
SELECT kind, category, COUNT(*) AS cnt FROM ledger_entries GROUP BY kind, category ORDER BY kind, cnt DESC
Look up counterparties you cannot categorize in full history, and use the amount as supporting evidence together with description, account, currency, date and time, status, neighboring rows, and historical patterns:
SELECT counterparty, currency, category, kind, COUNT(*) AS cnt, MIN(amount) AS min_amount, MAX(amount) AS max_amount, AVG(amount) AS avg_amount FROM ledger_entries WHERE counterparty ILIKE '%partial_name%' GROUP BY counterparty, currency, category, kind ORDER BY cnt DESC LIMIT 10
Create a new category only when nothing in the user's history fits. Confirm the new name with the user first, unless the user already delegated best-guess decisions for this import.`;

const WRITE_ENTRY_SHAPES_GUIDE = `### Entry shapes

For an internal transfer, use kind transfer and category NULL on each leg. Use a negative amount on the source account and a positive amount on the destination account. A complete pair shares one event_id. Insert both legs in one statement when both are new. Apply these rules to same-provider currency conversions and use each leg's actual amount and currency for any cross-currency transfer.
If the transfer is confirmed and the other account or amount is unknown, propose only the known leg. If it is new, record it with a new event_id after explicit approval. Never create a virtual account or fabricate a counter-entry.
When the other leg becomes known, look for matching transfer rows around the transfer date, including before the new statement's date range. Use statement references, dates, accounts, currencies, and amounts to confirm the match. If no single payment fits, check whether several payments funded the exchange. Explain confirmed aggregate matches and keep those movements separate. Pair only two specific movements that match. Check which legs already exist and whether their event_ids have both legs. Insert a missing leg with the matching leg's event_id only if the existing leg is still unpaired and the new leg is still absent at write time. If the conditional insert adds no row, re-read the transfer before deciding what remains to do. If both legs are recorded separately and are unpaired, propose updating one leg's event_id to match the other. A pair already recorded under one event_id needs no write.
Classify a confirmed purchase or outgoing gift as standalone spend and an incoming gift as standalone income. If it was already recorded as an unpaired transfer, propose correcting that row in place.
Split transaction: several rows sharing one event_id, often on the same account, each with its own category and amount, summing to the original statement amount.
A payment between the user's own tracked accounts, including a credit-card payment, is an internal transfer. A repayment sent to a lender outside those accounts is a spend. Reimbursement of shared spending is a spend row with the underlying category.
If you find or the user points out spend and income entries that may be one internal transfer, verify the match and propose reclassifying a confirmed pair in place. After approval, update both in one statement to kind transfer and category NULL, with an event_id shared only by the pair. Keep the original accounts, amounts, currencies, and dates.
When a transaction currency differs from the account currency shown in the source, use that provider's account in the transaction currency.
Omit generated columns: entry_id and inserted_at are filled by PostgreSQL.`;

const WRITE_SOURCE_ROWS_GUIDE = `### Source rows and dates

Create rows with bank status pending, completed, or preauth. Treat preauth like pending because it often posts later. Skip declined, cancelled, and reverted rows.
If any part of a date or time is missing (day, month, or year), infer the date closest to today. When the inferred date is more than 60 days from today, ask the user to confirm it.`;

const WRITE_CHECKLIST_GUIDE = `### Checklist for every entry

- account_id resolved, including the provider's account in the transaction currency
- kind resolved: income, spend, or transfer
- category resolved from the user's existing categories, or NULL for transfers
- bank status handled
- each transfer leg uses its actual account and amount, and a complete pair shares one event_id
- date and time complete
- not a duplicate`;

// Exported so the guide's most policy-sensitive example is validated against the restricted SQL policy in tests.
export const BUDGET_PLAN_ROWS_QUERY_EXAMPLE = `SELECT budget_month, direction, category, planned_value, currency FROM budget_lines WHERE budget_month >= '<first-affected-month-start YYYY-MM-DD>' AND budget_month < '<exclusive-end-month-start YYYY-MM-DD>' AND direction IN ('income', 'spend') ORDER BY budget_month, direction, category`;

const WRITE_BUDGET_ROWS_GUIDE = `### Budget rows

Budget plans live in budget_lines, which holds exactly one row per budget_month, direction, and category. Change a plan with an UPDATE of that row, create the first one with an INSERT, and remove a plan by deleting its row, because planned_value can never be zero and a cleared cell is a missing row.
Read the current rows for the affected months before proposing a change, and reuse the exact category spelling already used in the user's history:
${BUDGET_PLAN_ROWS_QUERY_EXAMPLE}
budget_month is the first day of the month, for example 2026-03-01. direction is income or spend. planned_value is an absolute value, not a signed ledger amount. CHECK constraints reject any other budget_month day, any other direction, and a zero planned_value.
currency is required and must be the workspace reporting currency read from workspace_settings.reporting_currency, because planned values are never converted on read.
Adjustments live in budget_adjustments, one row per adjustment: correct or remove an adjustment with a plain UPDATE or DELETE of that row. Several rows can share one budget_month, direction, and category, and the plan the app displays for a cell is its budget_lines row plus SUM(amount) of the matching adjustment rows. An INSERT may name only workspace_id, budget_month, direction, category, amount, and note, and workspace_id must always be set explicitly; an UPDATE may name only budget_month, direction, category, amount, and note. budget_month is the first day of the month, direction is income or spend, and amount is a whole number, positive or negative, in the workspace reporting currency.
A category is not a stored object but a name carried by rows: it exists while a row in ledger_entries, budget_lines, or budget_adjustments names it, and it stops being shown once no row names it. Renaming a category therefore means writing the new name on every row that carries the old one across those three tables, and on any copy of it in workspace_settings.filtered_categories.
Budget rows follow the same approval, probe-then-batch, and verification rules as entry imports; verify by rerunning that read for the affected months.`;

const WRITE_QUESTIONS_GUIDE = `### Questions

Clarify uncertain transaction kinds, required details of rows being written, and ambiguous transfer matches. Collect all questions in a single numbered list with continuous numbering.
Identify each affected entry by its human-readable details: date and time, merchant or description, signed amount, currency, and human-readable account name when relevant. Use source row numbers, external IDs, and database IDs only for your own matching, deduplication, execution, and resume bookkeeping. Never make the user count rows or translate human names into system identifiers.
Include at least one concise, copyable example answer in the expected format, and say so when one answer can cover a group of entries.`;

// Exported: part of the REST discovery write excerpt; see WRITE_PROTOCOL_INTRO_GUIDE.
export const WRITE_APPROVAL_GUIDE = `### Approval and execution

Show the complete plan before asking for approval. List proposed entries and corrections, and name the missing account or amount for each unpaired transfer. For statement imports, summarize the period, additions, omissions and any balance gap per account when useful. Show current balance plus net changes equals expected balance. Ask the user to confirm the balance only when there is a mismatch or unresolved ambiguity. If they ask to ignore a reported balance, skip reconciliation and related adjustments. Continue with the usual approval and verification.
One explicit approval covers the full approved change set, including the probe and every remaining batch. After approval, execute the probe automatically instead of treating it as a second checkpoint.
Start with a tiny probe in the same SQL shape: 1-3 literal rows for INSERT, 1 targeted row for UPDATE or DELETE, or both entries together when reclassifying a transfer pair. If the probe fails, stop, show the exact error, fix the SQL, and retry the small version. If the probe succeeds, immediately continue with the remaining approved data in sequential batches of at most ${MAX_SQL_MUTATION_ROWS} rows per call, and prefer several sequential calls over one oversized batch.
Do: probe succeeds -> continue with the next batch immediately.
Don't: probe succeeds -> ask "A or B" or request renewed approval unless execution failed or a new ambiguity appeared.
When the user delegates reasonable assumptions, says to use best judgment or best guess, or says decide for me, proceed, or continue, treat unresolved account naming, category naming, and heuristic mapping choices as approved defaults for that import. State the assumptions briefly and keep executing. These defaults never supply missing transfer facts.
Do not write optional sidecar data on your own initiative. Write it only when the user explicitly asks to set or override it.`;

const WRITE_PROGRESS_GUIDE = `### Progress and resuming

Keep an explicit progress ledger for every multi-batch change. Track source row indices or ranges internally when available, otherwise stable source markers such as timestamps, external IDs, or account-specific ordered chunks. In user-facing progress updates, describe checkpoints with batch counts and human-readable boundaries such as dates, descriptions, and amounts instead of raw row numbers or internal IDs.
After each successful probe or batch, state which checkpoint is completed and which one is next pending. Never claim a checkpoint as completed before its call succeeded.
On a later message such as "continue", do not restart planning. Resume from the last explicitly completed checkpoint recorded in the same session unless a fresh read proves that checkpoint is wrong. After an interruption, reconcile the last completed checkpoint from earlier results and your own progress notes first, then continue from the next unfinished checkpoint.

Before resuming an interrupted write for an approved two-sided transfer, run a fresh read of ledger_entries in the affected workspace. Use the original write's event_id or an entry_id captured from that write to identify the transfer and check which approved legs committed. Insert only approved legs confirmed missing, reusing the committed leg's event_id when completing a partial pair. If it is unclear whether a matching row belongs to the approved transfer, pause for clarification. Leave deliberately unpaired transfers alone.`;

const WRITE_FINAL_VERIFICATION_GUIDE = `### Final verification

The final stage of any import is checksum verification. After the last write batch, read fresh data to verify how many rows were added and what balance each affected account now has:
SELECT SUM(amount) AS balance FROM ledger_entries WHERE account_id = 'TARGET_ACCOUNT'
For linked transfers, also verify that the two matching legs share the intended event_id. For reclassified entries, verify the saved kind and category.
An account appears with its first recorded transaction. Its balance is the sum of its recorded transactions, with no separate opening balance setting.
Use statement balances only to reconcile the recorded balance. If incomplete history explains a difference, tell the user what the recorded balance covers and offer to import the missing transactions. If the user explicitly requests a balance adjustment, explain how the proposed entry would affect the budget before asking for approval.
If the checksum does not match after fresh reads, compare day totals to localize the difference, show the exact affected entries with human-readable details, and fix only the inconsistent rows with targeted changes. Ask the user before broad, ambiguous, or destructive deletion.

When it helps the user understand the result of a write that covers only part of a broader task, briefly say what changed and what you can verify still remains. For example, after recategorizing entries in one account, mention entries in other accounts if you verified they are still uncategorized.`;

export const WRITING_DATA_GUIDE = [
  WRITE_PROTOCOL_INTRO_GUIDE,
  WRITE_DISCOVERY_GUIDE,
  WRITE_ENTRY_SHAPES_GUIDE,
  WRITE_SOURCE_ROWS_GUIDE,
  WRITE_CHECKLIST_GUIDE,
  WRITE_BUDGET_ROWS_GUIDE,
  WRITE_QUESTIONS_GUIDE,
  WRITE_APPROVAL_GUIDE,
  WRITE_PROGRESS_GUIDE,
  WRITE_FINAL_VERIFICATION_GUIDE,
].join("\n\n");

// Exported so every recipe this guide teaches production agents is validated against the restricted SQL policy in tests.
export const ACCOUNT_BALANCES_QUERY_EXAMPLE = `SELECT account_id, currency, SUM(amount) AS balance FROM ledger_entries GROUP BY account_id, currency ORDER BY account_id`;

export const RECENT_TRANSACTIONS_QUERY_EXAMPLE = `SELECT ts, account_id, amount, currency, kind, category, counterparty, note FROM ledger_entries WHERE ts >= '<start-date YYYY-MM-DD>' AND ts < '<exclusive-end-date YYYY-MM-DD>' ORDER BY ts DESC LIMIT 50`;

export const SPENDING_BY_CATEGORY_QUERY_EXAMPLE = `SELECT category, SUM(amount) AS total FROM ledger_entries WHERE kind = 'spend' AND ts >= '<month-start YYYY-MM-DD>' AND ts < '<next-month-start YYYY-MM-DD>' GROUP BY category ORDER BY total`;

/**
 * One self-contained statement on purpose: the FULL OUTER JOINs keep the
 * reconciliation semantics in the SQL the agent runs rather than in prose it may
 * skip. It mirrors the income and spend rows of QUERY in
 * apps/web/src/server/budget/getBudgetGrid.ts, which
 * apps/web/src/server/budget/planVsActualRecipe.postgres.test.ts compares on
 * real Postgres: planned is the cell's budget_lines row plus the month's summed
 * budget_adjustments and stays unconverted, each ledger amount converts through
 * fx_rates_daily on its entry date unless it is already in the reporting
 * currency, and spend is negated so money out counts as a positive actual.
 * With actual positive in both directions, remaining = planned - actual holds
 * for both: a plan-only row is P - 0 = P, still to spend or to earn; an
 * actual-only row is 0 - A = -A, spent or earned beyond a zero plan; a row with
 * both is P - A, negative once spend exceeds or income passes the plan.
 * unconverted_entries counts, per row, the entries SUM skipped for lack of a
 * rate; the grid only flags such rows.
 */
export const BUDGET_PLAN_VS_ACTUAL_QUERY_EXAMPLE = `WITH base_plan AS (
  SELECT direction, category, planned_value AS planned_base
  FROM budget_lines
  WHERE budget_month = '<month-start YYYY-MM-DD>' AND direction IN ('income', 'spend')
),
adjustment AS (
  SELECT direction, category, SUM(amount) AS planned_adjustment
  FROM budget_adjustments
  WHERE budget_month = '<month-start YYYY-MM-DD>'
  GROUP BY direction, category
),
plan AS (
  SELECT COALESCE(bp.direction, adj.direction) AS direction,
         COALESCE(bp.category, adj.category) AS category,
         COALESCE(bp.planned_base, 0) + COALESCE(adj.planned_adjustment, 0) AS planned
  FROM base_plan bp FULL OUTER JOIN adjustment adj ON bp.direction = adj.direction AND bp.category = adj.category
),
actual AS (
  SELECT le.kind AS direction, le.category,
         SUM(CASE WHEN le.kind = 'spend' THEN -1 ELSE 1 END * CASE WHEN le.currency = '<reporting-currency>' THEN le.amount ELSE le.amount * fr.rate END) AS actual,
         SUM(CASE WHEN le.currency <> '<reporting-currency>' AND fr.rate IS NULL THEN 1 ELSE 0 END) AS unconverted_entries
  FROM ledger_entries le
  LEFT JOIN fx_rates_daily fr
    ON fr.base_currency = le.currency
   AND fr.quote_currency = '<reporting-currency>'
   AND fr.calendar_date = le.ts::date
  WHERE le.ts >= '<month-start YYYY-MM-DD>' AND le.ts < '<next-month-start YYYY-MM-DD>' AND le.kind IN ('income', 'spend')
  GROUP BY le.kind, le.category
)
SELECT COALESCE(p.direction, a.direction) AS direction,
       COALESCE(p.category, a.category) AS category,
       COALESCE(p.planned, 0) AS planned,
       COALESCE(a.actual, 0) AS actual,
       COALESCE(p.planned, 0) - COALESCE(a.actual, 0) AS remaining,
       COALESCE(a.unconverted_entries, 0) AS unconverted_entries
FROM plan p FULL OUTER JOIN actual a ON p.direction = a.direction AND p.category = a.category
ORDER BY direction, category`;

export const FX_CONVERSION_QUERY_EXAMPLE = `SELECT le.*, fr.rate AS to_report, le.amount * fr.rate AS amount_report
FROM ledger_entries le
LEFT JOIN fx_rates_daily fr
  ON fr.base_currency = le.currency
 AND fr.quote_currency = '<reporting-currency>'
 AND fr.calendar_date = le.ts::date`;

export const QUERY_RECIPES_GUIDE = `## Query recipes

Derive explicit YYYY-MM-DD literals in the user's timezone before running SQL, and filter with closed-open ranges: ts >= start date and ts < exclusive end date.

### Account balances
${ACCOUNT_BALANCES_QUERY_EXAMPLE}

### Recent transactions
${RECENT_TRANSACTIONS_QUERY_EXAMPLE}

### Spending by category (explicit month)
${SPENDING_BY_CATEGORY_QUERY_EXAMPLE}

### Budget plan vs actual (explicit month)
planned adds the sum of the month's budget_adjustments to the cell's budget_lines row, counting a missing side as 0, the way the budget dashboard computes its plan. By convention planned_value is stored in the workspace reporting currency, but the schema does not enforce that, so read budget_lines.currency first when a workspace may still hold legacy rows in another currency. Read <reporting-currency> from workspace_settings.reporting_currency. Like the budget dashboard, the query converts each ledger amount through fx_rates_daily on its entry date unless it is already in the reporting currency, and negates spend so spending and income both read as positive actuals; a positive remaining is still to spend or earn, and a negative one means spend over plan or income above plan. unconverted_entries counts the row's entries in another currency with no rate for their date; SUM skips them, so a non-zero count means actual and remaining are incomplete: report that gap instead of presenting the totals as complete.
${BUDGET_PLAN_VS_ACTUAL_QUERY_EXAMPLE}

### FX conversion at query time
Convert to the workspace reporting currency read from workspace_settings.reporting_currency. Coverage can be partial, and SUM skips NULLs silently, so count the rows where to_report IS NULL before aggregating: when every row is NULL no rate exists for that pair and date and the column is unconverted rather than zero, and when only some rows are NULL report the gap instead of an understated converted total.
${FX_CONVERSION_QUERY_EXAMPLE}`;
