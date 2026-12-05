#!/usr/bin/env node
/**
 * Extract the subscription leverage table from the model-plan-chart page.
 *
 * The published page embeds a single `const DATA = { ... }` object literal
 * (roughly 5.8 MB in 2026-12) that the chart renders client-side. This script
 * pulls that literal out by brace matching, evaluates it in a throwaway vm
 * context, and writes a long CSV of plan × model leverage rows plus a plan
 * index and a provenance manifest. The page itself is never modified.
 *
 * Why only the plan points: `DATA.points` also contains official-API points
 * (src === "api"), whose leverage is 1 by definition. Subscription leverage is
 * the empirical quantity we need, so those rows are skipped and counted.
 *
 * Usage:
 *   node scripts/extract_leverage.mjs
 *   node scripts/extract_leverage.mjs --html cost/model-plan-chart.pages.dev.html \
 *     --out docs/data/pricing
 *
 * Outputs (default `docs/data/pricing/`):
 *   leverage.csv  one row per plan × model × effort × time-of-day variant
 *   plans.csv     one row per subscription plan
 *   meta.json     source date, fx, hash, column definitions, counts, warnings
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { toCsv } from "./lib/csv.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_HTML = path.join(ROOT, "cost/model-plan-chart.pages.dev.html");
const DEFAULT_OUT = path.join(ROOT, "docs/data/pricing");
const SCRIPT_VERSION = 1;

const args = parseArgs(process.argv.slice(2));
const htmlPath = path.resolve(args.html || DEFAULT_HTML);
const outDir = path.resolve(args.out || DEFAULT_OUT);
const quiet = Boolean(args.quiet);
const dryRun = Boolean(args["dry-run"]);

if (!fs.existsSync(htmlPath)) {
  fail(`HTML source not found: ${htmlPath}`);
}

const warnings = [];
const html = fs.readFileSync(htmlPath, "utf8");
const literal = extractDataLiteral(html);
const DATA = vm.runInNewContext(`(${literal})`, Object.create(null), { timeout: 60_000 });

validateData(DATA);
const plansById = new Map();
for (const plan of DATA.plans) {
  const id = planId(plan);
  if (plansById.has(id)) warnings.push(`duplicate plan id: ${id}`);
  plansById.set(id, plan);
}

const rows = [];
const pointStats = { total: DATA.points.length, plan: 0, api: 0, skipped: 0 };
const planCounts = new Map();
const families = new Set();
let leverageMismatches = 0;
let nonPositiveLeverage = 0;

for (const point of DATA.points) {
  if (point.src !== "plan") {
    pointStats.api += point.src === "api" ? 1 : 0;
    pointStats.skipped += point.src === "api" ? 0 : 1;
    continue;
  }
  pointStats.plan += 1;

  const id = planId(point);
  const plan = plansById.get(id);
  if (!plan) {
    warnings.push(`point references unknown plan: ${id} (${point.id})`);
    continue;
  }

  const apiCost = finite(point.api);
  const planCost = finite(point.cost);
  const exact = apiCost !== null && planCost !== null && planCost > 0 ? apiCost / planCost : null;
  const published = finite(point.lev);
  if (exact !== null && published !== null && Math.abs(exact - published) > 0.06) {
    leverageMismatches += 1;
  }
  if (exact !== null && exact <= 0) {
    nonPositiveLeverage += 1;
    warnings.push(`non-positive leverage: ${point.id}`);
  }

  const best = finite(point.best);
  const worst = finite(point.worst);
  const leverageMin = apiCost !== null && worst > 0 ? apiCost / worst : null;
  const leverageMax = apiCost !== null && best > 0 ? apiCost / best : null;

  const row = {
    plan_id: id,
    vendor_key: point.vkey ?? plan.vkey ?? "",
    vendor: point.vendor ?? plan.vendor ?? "",
    plan: plan.plan ?? point.plan ?? "",
    plan_full: plan.full ?? point.planFull ?? "",
    monthly_cny: round(plan.price, 2),
    plan_price_confidence: plan.verdict ?? "",
    plan_legacy: plan.legacy ? "1" : "0",
    model_family: point.family ?? "",
    model_aa_name: point.aaName ?? "",
    effort: point.effort ?? "",
    slug: point.slug ?? "",
    maker: point.mk ?? "",
    time_of_day: point.tod ?? "",
    leverage_published: round(published, 1),
    leverage_exact: round(exact, 4),
    leverage_min: round(leverageMin, 4),
    leverage_max: round(leverageMax, 4),
    api_cost_usd: round(apiCost, 6),
    plan_cost_usd: round(planCost, 6),
    plan_cost_min_usd: round(best, 6),
    plan_cost_max_usd: round(worst, 6),
    aa_score: round(finite(point.score), 2),
    source_count: integer(point.nsrc),
    leverage_confidence: point.verdict ?? "",
    method: point.method ?? "",
    notes: Array.isArray(point.flags) ? point.flags.join(" | ") : "",
  };
  rows.push(row);

  families.add(point.family);
  const key = id;
  const agg = planCounts.get(key) || { families: new Set(), rows: 0, levMin: null, levMax: null };
  agg.families.add(point.family);
  agg.rows += 1;
  if (exact !== null) {
    agg.levMin = agg.levMin === null ? exact : Math.min(agg.levMin, exact);
    agg.levMax = agg.levMax === null ? exact : Math.max(agg.levMax, exact);
  }
  planCounts.set(key, agg);
}

if (!rows.length) fail("DATA.points contained no subscription rows; refusing to write an empty table.");

rows.sort(compareRows);

const planRows = DATA.plans.map((plan) => {
  const id = planId(plan);
  const agg = planCounts.get(id);
  return {
    plan_id: id,
    vendor_key: plan.vkey ?? "",
    vendor: plan.vendor ?? "",
    plan: plan.plan ?? "",
    plan_full: plan.full ?? "",
    monthly_cny: round(plan.price, 2),
    price_confidence: plan.verdict ?? "",
    legacy: plan.legacy ? "1" : "0",
    legacy_note: plan.legacy ?? "",
    leverage_rows: agg?.rows ?? 0,
    model_count: agg?.families.size ?? 0,
    leverage_min: round(agg?.levMin, 4),
    leverage_max: round(agg?.levMax, 4),
  };
});
planRows.sort(
  (a, b) =>
    a.vendor.localeCompare(b.vendor) ||
    Number(a.monthly_cny) - Number(b.monthly_cny) ||
    a.plan.localeCompare(b.plan)
);

const generated = String(DATA.generated ?? "");
const source = String(DATA.source ?? "");
const fx = finite(DATA.fx);
const sha256 = crypto.createHash("sha256").update(html).digest("hex");

const leverageCsv = toCsv(Object.keys(rows[0]), rows.map((row) => Object.values(row)));
const plansCsv = toCsv(Object.keys(planRows[0]), planRows.map((row) => Object.values(row)));

const meta = {
  schemaVersion: 1,
  script: "scripts/extract_leverage.mjs",
  scriptVersion: SCRIPT_VERSION,
  extracted_at: new Date().toISOString(),
  source_page: {
    generated,
    source,
    fx_cny_per_usd: fx,
  },
  html: {
    path: path.relative(ROOT, htmlPath).replace(/\\/g, "/"),
    bytes: Buffer.byteLength(html, "utf8"),
    sha256,
  },
  counts: {
    points_total: pointStats.total,
    subscription_points: pointStats.plan,
    api_points: pointStats.api,
    plans: DATA.plans.length,
    model_families: families.size,
    leverage_rows: rows.length,
    leverage_rows_peak_or_single: rows.filter((row) => row.time_of_day !== "闲时").length,
  },
  columns: {
    leverage_csv: {
      plan_id: "vkey|plan, stable join key",
      monthly_cny: "plan price per month in CNY (source already normalised by its fx)",
      model_family: "model family as named by the source page",
      model_aa_name: "Artificial Analysis display name (effort included)",
      effort: "reasoning effort tier; 默认 means the plan lists one tier only",
      time_of_day: "高峰 / 闲时 for plans with time-of-day pricing, empty otherwise",
      leverage_published: "the leverage printed by the source page (1 decimal)",
      leverage_exact: "recomputed api_cost_usd / plan_cost_usd (4 decimals)",
      leverage_min: "api_cost_usd / plan_cost_max_usd (conservative plan cost)",
      leverage_max: "api_cost_usd / plan_cost_min_usd (optimistic plan cost)",
      api_cost_usd: "official-API cost for the benchmark task, USD",
      plan_cost_usd: "subscription-equivalent cost for the same task, USD",
      leverage_confidence: "source page confidence label for the cost estimate",
      notes: "source page flags, joined with ' | '",
    },
    formula: "leverage = official API cost per task / subscription-equivalent cost per task",
  },
  warnings: dedupe(warnings),
  diagnostics: {
    leverage_published_vs_exact_over_0_06: leverageMismatches,
    non_positive_leverage_rows: nonPositiveLeverage,
  },
};

if (!quiet) {
  const levs = rows.map((row) => Number(row.leverage_exact)).filter(Number.isFinite).sort((a, b) => a - b);
  const median = levs.length ? levs[Math.floor(levs.length / 2)] : null;
  console.log(`Source: ${path.relative(ROOT, htmlPath)} (${meta.html.bytes.toLocaleString()} bytes, sha256 ${sha256.slice(0, 12)})`);
  console.log(`DATA generated: ${generated}; fx: ${fx}`);
  console.log(
    `Points: ${pointStats.total} total, ${pointStats.plan} subscription, ${pointStats.api} API (skipped)`
  );
  console.log(
    `Plans: ${planRows.length}; model families: ${families.size}; leverage rows: ${rows.length}`
  );
  console.log(
    `Leverage (exact): min ${levs[0]?.toFixed(3)}, median ${median?.toFixed(2)}, max ${levs.at(-1)?.toFixed(2)}`
  );
  if (warnings.length) {
    console.log(`Warnings (${warnings.length}):`);
    for (const warning of dedupe(warnings).slice(0, 20)) console.log(`  - ${warning}`);
  }
}

if (dryRun) {
  if (!quiet) console.log("Dry run: no files written.");
  process.exit(0);
}

fs.mkdirSync(outDir, { recursive: true });
writeAtomic(path.join(outDir, "leverage.csv"), leverageCsv);
writeAtomic(path.join(outDir, "plans.csv"), plansCsv);
writeAtomic(path.join(outDir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);

if (!quiet) {
  console.log(`Wrote ${path.relative(ROOT, path.join(outDir, "leverage.csv"))} (${rows.length} rows)`);
  console.log(`Wrote ${path.relative(ROOT, path.join(outDir, "plans.csv"))} (${planRows.length} rows)`);
  console.log(`Wrote ${path.relative(ROOT, path.join(outDir, "meta.json"))}`);
}

// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    if (key === "quiet" || key === "dry-run") {
      out[key] = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) fail(`missing value for --${key}`);
    out[key] = value;
    i += 1;
  }
  return out;
}

function fail(message) {
  console.error(`extract_leverage: ${message}`);
  process.exit(1);
}

function planId(plan) {
  return `${plan.vkey ?? ""}|${plan.plan ?? ""}`;
}

function finite(value) {
  if (value === null || value === undefined || value === "") return null;
  const num = typeof value === "number" ? value : Number(value);
  return Number.isFinite(num) ? num : null;
}

function round(value, digits) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return "";
  return Number(Number(value).toFixed(digits));
}

function integer(value) {
  const num = finite(value);
  return num === null ? "" : Math.trunc(num);
}

function dedupe(items) {
  return [...new Set(items)];
}

function compareRows(a, b) {
  return (
    a.vendor_key.localeCompare(b.vendor_key) ||
    a.plan.localeCompare(b.plan) ||
    a.model_family.localeCompare(b.model_family) ||
    a.effort.localeCompare(b.effort) ||
    a.time_of_day.localeCompare(b.time_of_day)
  );
}

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, file);
}

/**
 * Locate the `const DATA = {` literal and return its exact object text.
 * The scanner is quote/comment aware so braces inside strings (URLs, notes)
 * do not end the object early. Compatibility with the trailing I18N marker is
 * checked when present; a changed page still fails loudly if no DATA is found.
 */
function extractDataLiteral(source) {
  const match = /const\s+DATA\s*=\s*\{/.exec(source);
  if (!match) fail("could not find `const DATA = {` in the HTML source");
  const start = source.indexOf("{", match.index);

  let depth = 0;
  let state = "code";
  let quote = "";
  let end = -1;
  for (let i = start; i < source.length; i += 1) {
    const c = source[i];
    const next = source[i + 1];
    if (state === "code") {
      if (c === '"' || c === "'" || c === "`") {
        state = "string";
        quote = c;
      } else if (c === "/" && next === "/") {
        state = "line-comment";
        i += 1;
      } else if (c === "/" && next === "*") {
        state = "block-comment";
        i += 1;
      } else if (c === "{") {
        depth += 1;
      } else if (c === "}") {
        depth -= 1;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    } else if (state === "string") {
      if (c === "\\") i += 1;
      else if (c === quote) state = "code";
    } else if (state === "line-comment") {
      if (c === "\n") state = "code";
    } else if (state === "block-comment") {
      if (c === "*" && next === "/") {
        state = "code";
        i += 1;
      }
    }
  }
  if (end < 0) fail("unbalanced braces while reading the DATA literal");

  const tail = source.slice(end, end + 240);
  if (!/^\s*;?\s*\/\/\s*-+\s*文案/.test(tail)) {
    warnings.push("DATA literal did not end at the expected 文案 marker; brace matching still succeeded");
  }
  return source.slice(start, end);
}

function validateData(data) {
  if (!data || typeof data !== "object") fail("DATA is not an object");
  if (!Array.isArray(data.points) || data.points.length === 0) fail("DATA.points is missing or empty");
  if (!Array.isArray(data.plans)) fail("DATA.plans is missing");
  if (typeof data.generated !== "string" || !data.generated) fail("DATA.generated is missing");
  for (const point of data.points) {
    if (typeof point.src !== "string") fail(`point without src: ${point.id ?? "(no id)"}`);
  }
}
