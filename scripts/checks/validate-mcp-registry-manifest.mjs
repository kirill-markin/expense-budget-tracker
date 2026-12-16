import { readFileSync } from "node:fs";
import { Ajv } from "ajv";

/**
 * @param {string} path
 * @returns {object | boolean | string | number | null}
 */
function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`Could not read ${path} as JSON: ${error}`, { cause: error });
  }
}

const [schemaPath] = process.argv.slice(2);
if (!schemaPath || process.argv.length !== 3) {
  throw new Error("Usage: node scripts/checks/validate-mcp-registry-manifest.mjs <draft-07-schema.json>");
}

const schema = readJson(schemaPath);
if (typeof schema !== "boolean" && (schema === null || typeof schema !== "object" || Array.isArray(schema))) {
  throw new Error(`Draft-07 schema ${schemaPath} must be a JSON object or boolean`);
}

// Draft-07 format annotations are informational for this check.
const ajv = new Ajv({ strict: false, validateFormats: false });
/** @type {import("ajv").ValidateFunction} */
let validate;
try {
  validate = ajv.compile(schema);
} catch (error) {
  throw new Error(`Could not compile draft-07 schema ${schemaPath}: ${error}`, { cause: error });
}
if ("$async" in validate) {
  throw new Error(`Draft-07 schema ${schemaPath} must validate synchronously`);
}

const manifestPath = "server.json";
if (!validate(readJson(manifestPath))) {
  const errors = ajv.errorsText(validate.errors, { dataVar: manifestPath });
  throw new Error(`${manifestPath} is invalid against ${schemaPath}: ${errors}`);
}

process.stdout.write(`${manifestPath} is valid against ${schemaPath}\n`);
