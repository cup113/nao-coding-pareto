#!/usr/bin/env node
/**
 * Join the Code v3 benchmark table with the subscription leverage table.
 *
 * For every model row in the latest code_v3 CSV we keep the per-task grade and
 * the list-price cost, resolve the model to a family in leverage.csv, and carry
 * the plans that offer that family at the same reasoning tier. The viewer then
 * derives the subscription price of a task as:
 *
 *   actual_cny = list_cny / leverage
 *
 * The script writes one compact JSON document for the page and prints a
 * model-by-model coverage report. It never guesses a family from a fuzzy
 * prefix: unresolved names stay unmatched and keep their grades, so a missing
 * price is visible instead of silently pointing at the wrong model.
 *
 * Usage:
 *   node scripts/build_plan_pricing.mjs
 *   node scripts/build_plan_pricing.mjs --month 2026-12
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CNY_PER_USD,
  convertCurrency,
  isCodeV3AuxiliaryHeader,
  parseCodeV3RankGrade,
  parseCurrencyValue,
  parseCsv,
  parseModelTier,
} from "../docs/assets/benchmark-domain.js";
import { readCsvObjects } from "./lib/csv.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_OUT = path.join(ROOT, "docs/data/pricing/plan-pricing.json");
const BENCHMARK_DIR = path.join(ROOT, "docs/data/code_v3");

// The two datasets name the same model differently. Stripping the maker prefix
// ("Claude Opus 5.5" vs "Opus 5.5", "Tencent Hy4" vs "Hy4") plus punctuation is
// enough for today's tables; overrides stay available for future mismatches.
const MAKER_PREFIXES = ["claude", "tencent"];

const args = parseArgs(process.argv.slice(2));
const leveragePath = path.resolve(args.leverage || path.join(ROOT, "docs/data/pricing/leverage.csv"));
const metaPath = path.resolve(args.meta || path.join(ROOT, "docs/data/pricing/meta.json"));
const benchmarkPath = path.resolve(args.benchmark || defaultBenchmarkPath(args.month));
const outPath = path.resolve(args.out || DEFAULT_OUT);
const aliases = loadAliases(args.aliases);

for (const file of [leveragePath, benchmarkPath]) {
  if (!fs.existsSync(file)) fail(`input not found: ${file}`);
}

const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, "utf8")) : {};
const leverageRows = readCsvObjects(fs, leveragePath);
const { headers: header, rows: body } = parseCsv(fs.readFileSync(benchmarkPath, "utf8"));
const warnings = [];

if (!leverageRows.length) fail("leverage.csv is empty");
if (!body.length) fail("benchmark CSV is empty");

const modelIndex = header.findIndex((name) => /^(model|模型)$/i.test(name.trim()));
if (modelIndex !== 0) fail(`unexpected benchmark header: ${header.join(",")}`);

const taskColumns = header
  .map((name, index) => ({ name, index }))
  .filter(({ name, index }) => index !== modelIndex && !isCodeV3AuxiliaryHeader(name));
const scaffoldIndex = header.findIndex((name) => name.trim().toLowerCase() === "scaffold");
const thinkIndex = header.findIndex((name) => name.trim().toLowerCase() === "think");

const tasks = taskColumns.map(({ name }) => {
  const match = /^(.+?)\(([A-Z])\)\s*$/.exec(name.trim());
  return {
    id: match ? match[2] : name.trim(),
    name: match ? match[1].trim() : name.trim(),
    header: name.trim(),
  };
});

// family -> effort -> rows
const byFamily = new Map();
const familyRowCounts = new Map();
for (const row of leverageRows) {
  const family = row.model_family;
  if (!family) continue;
  familyRowCounts.set(family, (familyRowCounts.get(family) || 0) + 1);
  if (!byFamily.has(family)) byFamily.set(family, new Map());
  const byEffort = byFamily.get(family);
  const effort = row.effort || "默认";
  if (!byEffort.has(effort)) byEffort.set(effort, []);
  byEffort.get(effort).push(row);
}

const familyIndex = buildFamilyIndex([...byFamily.keys()], aliases);
const models = [];
const unmatched = [];

for (const cells of body) {
  const modelId = (cells[modelIndex] ?? "").trim();
  if (!modelId) continue;
  const { base, tier } = parseModelTier(modelId);
  const resolved = resolveFamily(base, tier, familyIndex, aliases, familyRowCounts);

  const taskData = {};
  let pricedTasks = 0;
  let listTotalCny = 0;
  for (const task of tasks) {
    const columnIndex = header.indexOf(task.header);
    const cell = parseTaskCell(cells[columnIndex] ?? "");
    taskData[task.id] = cell;
    if (typeof cell.listCny === "number" && Number.isFinite(cell.listCny)) {
      pricedTasks += 1;
      listTotalCny += cell.listCny;
    }
  }

  const model = {
    id: modelId,
    base,
    tier,
    family: resolved.family,
    matched: Boolean(resolved.family),
    match: resolved.how,
    tierMatch: null,
    maker: "",
    scaffold: scaffoldIndex >= 0 ? (cells[scaffoldIndex] ?? "").trim() : "",
    think: thinkIndex >= 0 ? (cells[thinkIndex] ?? "").trim() === "1" : false,
    tasks: taskData,
    plans: [],
    summary: {
      pricedTasks,
      listTotalCny: round(listTotalCny, 4),
      planCount: 0,
      leverageMin: null,
      leverageMax: null,
      monthlyMin: null,
      monthlyMax: null,
    },
  };

  if (!resolved.family) {
    unmatched.push({ id: modelId, base, tier, reason: resolved.reason });
    models.push(model);
    continue;
  }

  // A normalisation key can cover more than one published family name: the
  // Tencent Hy4 family is "Hy4" on Tencent's own plans and "Tencent Hy4" on
  // Kilo Code. Merge those rows instead of calling the model ambiguous.
  const effortRows = new Map();
  for (const family of resolved.families) {
    for (const [effort, rows] of byFamily.get(family) ?? []) {
      if (!effortRows.has(effort)) effortRows.set(effort, []);
      effortRows.get(effort).push(...rows);
    }
  }
  const efforts = [...effortRows.keys()].sort();
  let effort = null;
  if (tier && effortRows.has(tier)) {
    effort = tier;
    model.tierMatch = "exact";
  } else if (effortRows.has("默认")) {
    effort = "默认";
    model.tierMatch = "default";
  } else if (efforts.length === 1) {
    effort = efforts[0];
    model.tierMatch = "single";
  } else {
    unmatched.push({
      id: modelId,
      base,
      tier,
      reason: `family "${resolved.family}" has efforts [${efforts.join(", ")}] but not "${tier || "default"}"`,
    });
    model.matched = false;
    models.push(model);
    continue;
  }

  const plans = buildPlans(effortRows.get(effort));
  if (!plans.length) {
    unmatched.push({ id: modelId, base, tier, reason: `no leverage rows for ${resolved.family} / ${effort}` });
    model.matched = false;
    models.push(model);
    continue;
  }

  model.plans = plans;
  model.maker = plans.find((plan) => plan.maker)?.maker || "";
  const leverages = plans.map((plan) => plan.leverage).filter(Number.isFinite);
  const monthly = plans.map((plan) => plan.monthlyCny).filter(Number.isFinite);
  model.summary = {
    ...model.summary,
    planCount: plans.length,
    leverageMin: round(Math.min(...leverages), 4),
    leverageMax: round(Math.max(...leverages), 4),
    monthlyMin: round(Math.min(...monthly), 2),
    monthlyMax: round(Math.max(...monthly), 2),
  };
  models.push(model);
}

const taskStats = tasks.map((task) => {
  const cells = models.map((model) => model.tasks[task.id]).filter(Boolean);
  const prices = cells
    .map((cell) => cell.listCny)
    .filter((value) => typeof value === "number" && Number.isFinite(value));
  return {
    ...task,
    models: cells.filter((cell) => cell.status === "graded" || cell.status === "pass").length,
    priced: prices.length,
    medianListCny: round(median(prices), 2),
  };
});

const payload = {
  schemaVersion: 1,
  generated: new Date().toISOString(),
  formula: "actual_cny = list_cny / leverage",
  currency: "CNY",
  fx_cny_per_usd: CNY_PER_USD,
  sources: {
    leverage: {
      generated: meta?.source_page?.generated ?? "",
      source: meta?.source_page?.source ?? "",
      fx_cny_per_usd: meta?.source_page?.fx_cny_per_usd ?? null,
      html_sha256: meta?.html?.sha256 ?? "",
      extracted_at: meta?.extracted_at ?? "",
    },
    benchmark: {
      dataset_key: `code_v3|${benchmarkMonth(benchmarkPath)}|0`,
      month: benchmarkMonth(benchmarkPath),
      csv: path.relative(path.join(ROOT, "docs"), benchmarkPath).replace(/\\/g, "/"),
    },
  },
  benchmark: {
    modelCount: models.length,
    taskCount: tasks.length,
    matchedModels: models.filter((model) => model.matched).length,
  },
  tasks: taskStats,
  models,
  unmatched,
  warnings: dedupe(warnings),
};

fs.mkdirSync(path.dirname(outPath), { recursive: true });
writeJsonAtomic(outPath, payload);

// The page only needs the per-model plan list; grades and list prices already
// come from the CSV it has loaded. Keep this file small enough to fetch on
// demand when the subscription mode is opened.
const appModels = {};
for (const model of models) {
  if (!model.plans.length) continue;
  appModels[model.id] = {
    family: model.family,
    tierMatch: model.tierMatch,
    plans: model.plans.map((plan) => ({
      id: plan.id,
      vendor: plan.vendor,
      plan: plan.plan,
      full: plan.full,
      monthlyCny: plan.monthlyCny,
      leverage: plan.leverage,
      legacy: plan.legacy,
      confidence: plan.confidence,
      priceConfidence: plan.priceConfidence,
      offPeakLeverage: plan.offPeakLeverage,
      sourceCount: plan.sourceCount,
    })),
  };
}
const appPayload = {
  schemaVersion: 1,
  generated: new Date().toISOString(),
  formula: "actual_cny = list_cny / leverage",
  currency: "CNY",
  fx_cny_per_usd: CNY_PER_USD,
  leverage_generated: meta?.source_page?.generated ?? "",
  leverage_source: meta?.source_page?.source ?? "",
  benchmark_month: benchmarkMonth(benchmarkPath),
  models: appModels,
};
const appPath = path.join(path.dirname(outPath), "plan-leverage.json");
writeJsonAtomic(appPath, appPayload);

const bytes = fs.statSync(outPath).size;
const appBytes = fs.statSync(appPath).size;
console.log(`Benchmark: ${path.relative(ROOT, benchmarkPath)} — ${models.length} models, ${tasks.length} tasks`);
console.log(`Leverage: ${path.relative(ROOT, leveragePath)} — ${leverageRows.length} rows, ${byFamily.size} families`);
console.log(
  `Matched: ${payload.benchmark.matchedModels}/${models.length} models; plans embedded: ${models.reduce(
    (sum, model) => sum + model.plans.length,
    0
  )}`
);
console.log(`Wrote ${path.relative(ROOT, outPath)} (${(bytes / 1024).toFixed(1)} KB)`);
console.log(`Wrote ${path.relative(ROOT, appPath)} (${(appBytes / 1024).toFixed(1)} KB)`);

if (unmatched.length) {
  console.log(`Unmatched (${unmatched.length}):`);
  for (const item of unmatched) console.log(`  - ${item.id}: ${item.reason}`);
}
if (warnings.length) {
  console.log(`Warnings (${warnings.length}):`);
  for (const warning of dedupe(warnings).slice(0, 20)) console.log(`  - ${warning}`);
}

// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) fail(`missing value for --${key}`);
    out[key] = value;
    i += 1;
  }
  return out;
}

function fail(message) {
  console.error(`build_plan_pricing: ${message}`);
  process.exit(1);
}

function defaultBenchmarkPath(month) {
  if (month) {
    const file = path.join(BENCHMARK_DIR, `${month}.csv`);
    if (!fs.existsSync(file)) fail(`no benchmark CSV for month ${month}: ${file}`);
    return file;
  }
  const months = fs
    .readdirSync(BENCHMARK_DIR)
    .filter((name) => /^\d{4}-\d{2}\.csv$/.test(name))
    .sort();
  if (!months.length) fail(`no YYYY-MM.csv files under ${BENCHMARK_DIR}`);
  return path.join(BENCHMARK_DIR, months.at(-1));
}

function benchmarkMonth(file) {
  return path.basename(file, ".csv");
}

function loadAliases(file) {
  const target = file ? path.resolve(file) : path.join(ROOT, "scripts/model-aliases.json");
  if (!fs.existsSync(target)) return { overrides: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(target, "utf8"));
    return { overrides: parsed.overrides ?? {} };
  } catch (error) {
    fail(`could not read aliases: ${error.message}`);
  }
}

function normModelName(name) {
  let text = String(name ?? "").trim().toLowerCase();
  for (const prefix of MAKER_PREFIXES) {
    if (text.startsWith(`${prefix} `)) {
      text = text.slice(prefix.length).trim();
      break;
    }
  }
  return text.replace(/[^a-z0-9]+/g, "");
}

function buildFamilyIndex(families, aliasConfig) {
  const index = new Map();
  for (const family of families) {
    const key = normModelName(family);
    if (!index.has(key)) index.set(key, new Set());
    index.get(key).add(family);
  }
  for (const [from, to] of Object.entries(aliasConfig.overrides ?? {})) {
    const key = normModelName(from);
    if (!index.has(key)) index.set(key, new Set());
    index.get(key).add(to);
  }
  return index;
}

function resolveFamily(base, tier, index, aliasConfig, rowCounts) {
  const override = aliasConfig.overrides?.[base];
  if (override) return { family: override, families: [override], how: "override" };
  const key = normModelName(base);
  const candidates = index.get(key);
  if (!candidates || candidates.size === 0) {
    return { family: null, families: [], how: "none", reason: `no leverage family normalises to "${base}"` };
  }
  const families = [...candidates];
  return { family: pickFamily(families, rowCounts), families, how: "normalized" };
}

function pickFamily(families, rowCounts) {
  return [...families].sort(
    (a, b) =>
      (rowCounts.get(b) || 0) - (rowCounts.get(a) || 0) ||
      b.length - a.length ||
      a.localeCompare(b)
  )[0];
}

function buildPlans(rows) {
  // Time-of-day plans publish two rows per model: peak and off-peak. The
  // benchmark price is a working-hours price, so peak is the headline; the
  // off-peak leverage is kept as an optional field for a later toggle.
  const byPlan = new Map();
  for (const row of rows) {
    if (row.time_of_day === "闲时") continue;
    const id = row.plan_id;
    if (!byPlan.has(id)) byPlan.set(id, row);
    else warnings.push(`duplicate peak row for ${id} / ${row.model_family}; kept the first`);
  }

  const offPeak = new Map();
  for (const row of rows) {
    if (row.time_of_day !== "闲时") continue;
    offPeak.set(row.plan_id, Number(row.leverage_exact));
  }

  return [...byPlan.values()]
    .map((row) => {
      const exact = Number(row.leverage_exact);
      const published = Number(row.leverage_published);
      const leverage = Number.isFinite(exact) && exact > 0 ? exact : published;
      if (!Number.isFinite(leverage) || leverage <= 0) return null;
      return {
        id: row.plan_id,
        vendor: row.vendor,
        vkey: row.vendor_key,
        plan: row.plan,
        full: row.plan_full,
        monthlyCny: Number(row.monthly_cny),
        leverage: round(leverage, 4),
        leveragePublished: Number.isFinite(published) ? round(published, 1) : null,
        leverageMin: numberOrNull(row.leverage_min),
        leverageMax: numberOrNull(row.leverage_max),
        confidence: row.leverage_confidence,
        priceConfidence: row.plan_price_confidence,
        legacy: row.plan_legacy === "1",
        sourceCount: numberOrNull(row.source_count),
        offPeakLeverage: offPeak.has(row.plan_id) ? round(offPeak.get(row.plan_id), 4) : null,
        maker: row.maker,
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.monthlyCny - b.monthlyCny || a.vendor.localeCompare(b.vendor) || a.plan.localeCompare(b.plan));
}

function parseTaskCell(value) {
  const text = String(value ?? "").trim();
  if (!text) return { status: "empty" };
  if (/^skip$/i.test(text)) return { status: "skip" };
  if (/^pending$/i.test(text)) return { status: "pending" };
  if (/^pass$/i.test(text)) return { status: "pass", grade: "Pass" };
  if (/^failed/i.test(text)) {
    const detail = /^failed\s*\(([^)]*)\)/i.exec(text)?.[1] ?? null;
    return { status: "failed", detail };
  }

  const parsed = parseCodeV3RankGrade(text);
  if (parsed) {
    const price = parsed.price ? parseCurrencyValue(parsed.price) : null;
    const listNative = price ? price.amount : null;
    return {
      status: "graded",
      grade: parsed.grade,
      rank: parsed.rank === null ? null : Number(parsed.rank),
      currency: price?.currency ?? null,
      listNative: round(listNative, 4),
      listCny: price ? round(convertCurrency(price.amount, price.currency, "CNY"), 4) : null,
    };
  }

  warnings.push(`unparsed benchmark cell: "${text}"`);
  return { status: "unknown", raw: text };
}

function numberOrNull(value) {
  const num = Number(value);
  return Number.isFinite(num) && value !== "" ? num : null;
}

function round(value, digits) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return null;
  return Number(Number(value).toFixed(digits));
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function dedupe(items) {
  return [...new Set(items)];
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
}
