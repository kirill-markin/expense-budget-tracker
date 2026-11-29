import { z } from "zod";

import {
  AUTO_FILTER_DELAY_MINUTES,
  DATE_FORMATS,
  NUMBER_FORMATS,
  SUPPORTED_LOCALES,
  parseSupportedLocale,
  type AutoFilterDelayMinutes,
  type DateFormat,
  type NumberFormat,
  type SupportedLocale,
} from "@/lib/locale";
import { THEME_PREFERENCES, type ThemePreference } from "@/lib/theme";
import { INVALID_TIMEZONE_MESSAGE, parseTimezone } from "@/lib/timezone";
import { createBadRequestError } from "@/server/api/errors";
import { integerRangeSchema, parseWithSchema } from "@/server/api/validation";
import type { FilteredCategoryChanges } from "@/server/filteredModeSettings";

type ParsedUserSettingsBody = Readonly<{
  locale?: SupportedLocale;
  numberFormat?: NumberFormat;
  dateFormat?: DateFormat;
  autoFilterDelayMinutes?: AutoFilterDelayMinutes;
  theme?: ThemePreference;
  lowercase?: boolean;
  hasLocale: boolean;
  hasNumberFormat: boolean;
  hasDateFormat: boolean;
  hasAutoFilterDelayMinutes: boolean;
  hasTheme: boolean;
  hasLowercase: boolean;
}>;

type ParsedWorkspaceSettingsBody = Readonly<{
  reportingCurrency?: string;
  filteredModeEnabled?: boolean;
  filteredCategories?: ReadonlyArray<string> | null;
  filteredCategoryChanges?: FilteredCategoryChanges;
  firstDayOfWeek?: number;
  timezone?: string;
  hasReportingCurrency: boolean;
  hasFilteredCategories: boolean;
  hasFirstDayOfWeek: boolean;
  hasTimezone: boolean;
}>;

type ParsedCreateWorkspaceBody = Readonly<{
  name: string;
  timezone: string;
}>;

const localeSchema = z.unknown().transform((value, ctx): SupportedLocale => {
  const locale = typeof value === "string" ? parseSupportedLocale(value) : null;
  if (locale === null) {
    ctx.addIssue({ code: "custom", message: `Invalid locale. Expected one of: ${SUPPORTED_LOCALES.join(", ")}` });
    return z.NEVER;
  }
  return locale;
});

const numberFormatSchema = z.unknown().superRefine((value, ctx) => {
  if (typeof value !== "string" || !(NUMBER_FORMATS as ReadonlyArray<string>).includes(value)) {
    ctx.addIssue({ code: "custom", message: `Invalid numberFormat. Expected one of: ${NUMBER_FORMATS.join(", ")}` });
  }
}).transform((value): NumberFormat => value as NumberFormat);

const dateFormatSchema = z.unknown().superRefine((value, ctx) => {
  if (typeof value !== "string" || !(DATE_FORMATS as ReadonlyArray<string>).includes(value)) {
    ctx.addIssue({ code: "custom", message: `Invalid dateFormat. Expected one of: ${DATE_FORMATS.join(", ")}` });
  }
}).transform((value): DateFormat => value as DateFormat);

const autoFilterDelayMinutesSchema = z.unknown().superRefine((value, ctx) => {
  if (value === null) {
    return;
  }
  if (typeof value !== "number" || !(AUTO_FILTER_DELAY_MINUTES as ReadonlyArray<number>).includes(value)) {
    ctx.addIssue({ code: "custom", message: `Invalid autoFilterDelayMinutes. Expected one of: ${AUTO_FILTER_DELAY_MINUTES.join(", ")} or null` });
  }
}).transform((value): AutoFilterDelayMinutes => value as AutoFilterDelayMinutes);

const themeSchema = z.unknown().superRefine((value, ctx) => {
  if (typeof value !== "string" || !(THEME_PREFERENCES as ReadonlyArray<string>).includes(value)) {
    ctx.addIssue({ code: "custom", message: `Invalid theme. Expected one of: ${THEME_PREFERENCES.join(", ")}` });
  }
}).transform((value): ThemePreference => value as ThemePreference);

const reportingCurrencySchema = z.unknown().superRefine((value, ctx) => {
  if (typeof value !== "string" || !/^[A-Z]{3}$/.test(value)) {
    ctx.addIssue({ code: "custom", message: "Invalid reportingCurrency. Expected 3-letter ISO 4217 code" });
  }
}).transform((value): string => value as string);

const filteredCategoriesSchema = z.unknown().superRefine((value, ctx) => {
  if (value === null) {
    return;
  }
  if (!Array.isArray(value) || !value.every((entry: unknown): boolean => typeof entry === "string")) {
    ctx.addIssue({ code: "custom", message: "Invalid filteredCategories. Expected array of strings or null" });
  }
}).transform((value): ReadonlyArray<string> | null => value as ReadonlyArray<string> | null);

const filteredCategoryChangesSchema = z.object({
  add: z.array(z.string().min(1)),
  remove: z.array(z.string().min(1)),
}).superRefine(({ add, remove }, ctx) => {
  if (add.length === 0 && remove.length === 0) {
    ctx.addIssue({ code: "custom", message: "filteredCategoryChanges must add or remove at least one category" });
  }
  const removed = new Set(remove);
  if (add.some((category) => removed.has(category))) {
    ctx.addIssue({ code: "custom", message: "filteredCategoryChanges cannot add and remove the same category" });
  }
});

const timezoneSchema = z.unknown().superRefine((value, ctx) => {
  if (typeof value !== "string" || parseTimezone(value) === null) {
    ctx.addIssue({ code: "custom", message: INVALID_TIMEZONE_MESSAGE });
  }
}).transform((value): string => parseTimezone(value as string) as string);

const workspaceNameSchema = z.unknown().superRefine((value, ctx) => {
  if (typeof value !== "string" || value.trim().length === 0) {
    ctx.addIssue({ code: "custom", message: "name is required and must be a non-empty string" });
    return;
  }
  if (value.trim().length > 100) {
    ctx.addIssue({ code: "custom", message: "name must be 100 characters or fewer" });
  }
}).transform((value): string => (value as string).trim());

/**
 * Validate the PUT /api/user-settings request body.
 */
export const parseUserSettingsBody = (input: unknown): ParsedUserSettingsBody => {
  const parsed = parseWithSchema(input, z.object({
    locale: localeSchema.optional(),
    numberFormat: numberFormatSchema.optional(),
    dateFormat: dateFormatSchema.optional(),
    autoFilterDelayMinutes: autoFilterDelayMinutesSchema.optional(),
    theme: themeSchema.optional(),
    lowercase: z.boolean().optional(),
  }));

  const hasLocale = parsed.locale !== undefined;
  const hasNumberFormat = parsed.numberFormat !== undefined;
  const hasDateFormat = parsed.dateFormat !== undefined;
  const hasAutoFilterDelayMinutes = parsed.autoFilterDelayMinutes !== undefined;
  const hasTheme = parsed.theme !== undefined;
  const hasLowercase = parsed.lowercase !== undefined;

  if (!hasLocale && !hasNumberFormat && !hasDateFormat && !hasAutoFilterDelayMinutes && !hasTheme && !hasLowercase) {
    throw createBadRequestError("No fields to update");
  }

  return {
    locale: parsed.locale,
    numberFormat: parsed.numberFormat,
    dateFormat: parsed.dateFormat,
    autoFilterDelayMinutes: parsed.autoFilterDelayMinutes,
    theme: parsed.theme,
    lowercase: parsed.lowercase,
    hasLocale,
    hasNumberFormat,
    hasDateFormat,
    hasAutoFilterDelayMinutes,
    hasTheme,
    hasLowercase,
  };
};

/**
 * Validate the PUT /api/workspace-settings request body.
 */
export const parseWorkspaceSettingsBody = (input: unknown): ParsedWorkspaceSettingsBody => {
  const parsed = parseWithSchema(input, z.object({
    reportingCurrency: reportingCurrencySchema.optional(),
    filteredModeEnabled: z.boolean().optional(),
    filteredCategories: filteredCategoriesSchema.optional(),
    filteredCategoryChanges: filteredCategoryChangesSchema.optional(),
    firstDayOfWeek: integerRangeSchema("firstDayOfWeek", 1, 7).optional(),
    timezone: timezoneSchema.optional(),
  }));

  const hasReportingCurrency = parsed.reportingCurrency !== undefined;
  const hasFilteredCategories = parsed.filteredCategories !== undefined;
  const hasFirstDayOfWeek = parsed.firstDayOfWeek !== undefined;
  const hasTimezone = parsed.timezone !== undefined;

  if (hasFilteredCategories && parsed.filteredCategoryChanges !== undefined) {
    throw createBadRequestError("Provide either filteredCategories or filteredCategoryChanges");
  }
  if (!hasReportingCurrency && parsed.filteredModeEnabled === undefined && !hasFilteredCategories &&
      parsed.filteredCategoryChanges === undefined && !hasFirstDayOfWeek && !hasTimezone) {
    throw createBadRequestError("No fields to update");
  }

  return {
    reportingCurrency: parsed.reportingCurrency,
    filteredModeEnabled: parsed.filteredModeEnabled,
    filteredCategories: parsed.filteredCategories,
    filteredCategoryChanges: parsed.filteredCategoryChanges,
    firstDayOfWeek: parsed.firstDayOfWeek,
    timezone: parsed.timezone,
    hasReportingCurrency,
    hasFilteredCategories,
    hasFirstDayOfWeek,
    hasTimezone,
  };
};

export const parseCreateWorkspaceBody = (input: unknown): ParsedCreateWorkspaceBody =>
  parseWithSchema(input, z.object({
    name: workspaceNameSchema,
    timezone: timezoneSchema,
  }));
