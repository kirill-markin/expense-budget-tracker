export const EDGE_PROOF_HEADER = "x-nentaf-analytics-origin";

// ISO 3166-1 alpha-2, excluding Cloudflare's unresolved XX and T1 signals.
const countries: ReadonlySet<string> = new Set((
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ "
  + "CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR "
  + "GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP "
  + "KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT "
  + "MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW "
  + "SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ "
  + "UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW"
).split(" "));

export const isAnalyticsCountry = (code: string): boolean => countries.has(code);

// Keep this list aligned with Flashcards apps/backend/src/analyticsVisitor/consentJurisdiction.ts.
const flashcardsConsentRequiredCountries: ReadonlySet<string> = new Set([
  "AT", "BE", "BG", "CY", "CZ", "DE", "DK", "EE", "ES", "FI", "FR", "GR", "HR", "HU",
  "IE", "IS", "IT", "LI", "LT", "LU", "LV", "MT", "NL", "NO", "PL", "PT", "RO", "SE",
  "SI", "SK", "GB",
  "AX", "GF", "GP", "MQ", "MF", "RE", "YT",
]);

export const requiresFlashcardsConsent = (country: string | undefined): boolean =>
  country === undefined || !isAnalyticsCountry(country) || flashcardsConsentRequiredCountries.has(country);

const parseCountryAllowlist = (value: string | undefined): ReadonlySet<string> => {
  const allowed = new Set(value ? value.split(",").map((code) => code.trim()) : []);
  if (Array.from(allowed).some((code) => !isAnalyticsCountry(code))) {
    throw new Error("Analytics country allowlists must contain uppercase ISO 3166-1 alpha-2 codes");
  }
  return allowed;
};

type CountryLists = Readonly<{ consentExempt: string | undefined; dailyHash: string | undefined; aggregate: string | undefined }>;
export type PolicyRules = Readonly<
  | { mode: "flashcards" }
  | { mode: "configured"; consentExempt: ReadonlySet<string>; dailyHash: ReadonlySet<string>; aggregate: ReadonlySet<string> }
>;
export type VisitorPolicyMode = PolicyRules["mode"];

export const parseVisitorPolicyRules = (mode: string | undefined, lists: CountryLists): PolicyRules => {
  if (mode !== undefined && mode !== "" && mode !== "configured" && mode !== "flashcards") {
    throw new Error("Analytics visitor policy must be configured or flashcards");
  }

  const consentExempt = parseCountryAllowlist(lists.consentExempt);
  const dailyHash = parseCountryAllowlist(lists.dailyHash);
  const aggregate = parseCountryAllowlist(lists.aggregate);
  if (mode === "flashcards") {
    if (consentExempt.size !== 0 || dailyHash.size !== 0 || aggregate.size !== 0) {
      throw new Error("Analytics flashcards visitor policy requires empty country allowlists");
    }
    return { mode };
  }
  if (Array.from(aggregate).some((country) => dailyHash.has(country))) {
    throw new Error("Analytics daily hash and aggregate country lists must be disjoint");
  }
  return { mode: "configured", consentExempt, dailyHash, aggregate };
};
