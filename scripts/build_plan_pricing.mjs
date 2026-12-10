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
  getCodeV3StatusTone,
  isCodeV3AuxiliaryHeader,
  parseCodeV3RankGrade,
  parseCodeV3StatusPrice,
  parseCurrencyValue,
  parseCsv,
  parseModelTier,
} from "../docs/assets/benchmark-domain.js";
import { readCsvObjects } from "./lib/csv.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_OUT = path.join(ROOT, "docs/data/pricing/plan-pricing.json");
const DEFAULT_OVERRIDES = path.join(ROOT, "scripts/leverage-overrides.json");
const DEFAULT_DISPLAY = path.join(ROOT, "scripts/plan-display.json");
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
const overridesPath = path.resolve(args.overrides || DEFAULT_OVERRIDES);
const displayPath = path.resolve(args.display || DEFAULT_DISPLAY);
const aliases = loadAliases(args.aliases);
const overrides = loadOverrides(overridesPath);
const display = loadPlanDisplay(displayPath);
const strictStale = Boolean(args["strict-stale"]);

for (const file of [leveragePath, benchmarkPath]) {
  if (!fs.existsSync(file)) fail(`input not found: ${file}`);
}

const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, "utf8")) : {};
const leverageRows = readCsvObjects(fs, leveragePath);
const { headers: header, rows: body } = parseCsv(fs.readFileSync(benchmarkPath, "utf8"));
const warnings = [];

if (!leverageRows.length) fail("leverage.csv is empty");
if (!body.length) fail("benchmark CSV is empty");

const adjustmentReport = applyAdjustments(leverageRows, overrides.adjust, meta, warnings);
if (strictStale && adjustmentReport.some((item) => item.stale)) {
  fail("an adjustment references an older source snapshot; review it or rerun without --strict-stale");
}
const planIndex = new Map();
for (const row of leverageRows) {
  if (!planIndex.has(row.plan_id)) {
    planIndex.set(row.plan_id, {
      id: row.plan_id,
      plan: row.plan,
      legacy: row.plan_legacy === "1",
    });
  }
}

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

const addPlanReport = applyAddPlans(models, overrides.addPlans, byFamily, meta, warnings);
if (strictStale && addPlanReport.some((item) => item.stale)) {
  fail("a borrowed plan references an older source snapshot; review it or rerun without --strict-stale");
}
applyDisplayNames(models, display, warnings, [...planIndex.values()]);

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
    manual: {
      file: path.relative(ROOT, overridesPath).replace(/\\/g, "/"),
      adjustments: adjustmentReport.length,
      rules: overrides.addPlans.length,
      borrowedPlans: addPlanReport.length,
    },
    display: {
      file: path.relative(ROOT, displayPath).replace(/\\/g, "/"),
      aliases: Object.keys(display.plans).length,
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
      short: plan.short,
      monthlyCny: plan.monthlyCny,
      leverage: plan.leverage,
      ...(Number.isFinite(plan.sourceLeverage) ? { sourceLeverage: plan.sourceLeverage } : {}),
      legacy: plan.legacy,
      confidence: plan.confidence,
      priceConfidence: plan.priceConfidence,
      offPeakLeverage: plan.offPeakLeverage,
      sourceCount: plan.sourceCount,
      ...(plan.manual ? { manual: plan.manual } : {}),
      ...(plan.borrowed
        ? {
            borrowed: true,
            borrowConfidence: plan.borrowConfidence,
            borrowedFrom: plan.borrowedFrom,
            ...(plan.borrowStale ? { borrowStale: true } : {}),
          }
        : {}),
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
  manual_adjustments: adjustmentReport.length,
  borrowed_plans: addPlanReport.length,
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
console.log(
  `Manual: ${adjustmentReport.length} adjustment(s), ${addPlanReport.length} borrowed plan(s); aliases: ${
    Object.keys(display.plans).length
  }`
);
for (const item of adjustmentReport) {
  console.log(
    `  - adjust ${item.planId} / ${item.family}: ${item.before} -> ${item.after}${item.stale ? " (stale snapshot)" : ""}`
  );
}
for (const item of addPlanReport) {
  console.log(
    `  - borrow ${item.planId} for ${item.target} from ${item.from}: ${item.leverage}${item.stale ? " (stale snapshot)" : ""}`
  );
}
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
    if (key === "strict-stale") {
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

function loadOverrides(file) {
  if (!fs.existsSync(file)) fail(`overrides not found: ${file}`);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      adjust: Array.isArray(parsed?.adjust) ? parsed.adjust : [],
      addPlans: Array.isArray(parsed?.addPlans) ? parsed.addPlans : [],
    };
  } catch (error) {
    fail(`could not read overrides: ${error.message}`);
  }
}

function loadPlanDisplay(file) {
  if (!fs.existsSync(file)) fail(`plan display names not found: ${file}`);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return { plans: parsed?.plans && typeof parsed.plans === "object" ? parsed.plans : {} };
  } catch (error) {
    fail(`could not read plan display names: ${error.message}`);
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
        sourceLeverage: numberOrNull(row.source_leverage_exact),
        manual: normalizeManual(row.manual, row.manual_stale),
        borrowed: false,
        borrowConfidence: null,
        borrowedFrom: null,
        borrowStale: false,
        short: null,
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.monthlyCny - b.monthlyCny || a.vendor.localeCompare(b.vendor) || a.plan.localeCompare(b.plan));
}

function applyAdjustments(rows, adjustments, meta, warnings) {
  const list = Array.isArray(adjustments) ? adjustments : [];
  const touched = new Set();
  const report = [];

  for (const item of list) {
    validateAdjustment(item);
    const matches = rows.filter(
      (row) =>
        row.plan_id === item.plan_id &&
        row.model_family === item.model_family &&
        (!item.effort || row.effort === item.effort)
    );
    if (!matches.length) {
      fail(`adjustment matched no row: ${item.plan_id} / ${item.model_family}${item.effort ? ` / ${item.effort}` : ""}`);
    }
    for (const row of matches) {
      if (touched.has(row)) {
        fail(`row matched by more than one adjustment: ${item.plan_id} / ${row.model_family}`);
      }
      touched.add(row);

      const source = finiteNumber(row.leverage_exact) ?? finiteNumber(row.leverage_published);
      if (source === null || source <= 0) {
        fail(`adjustment target has no positive leverage: ${item.plan_id} / ${row.model_family}`);
      }
      const multiplier = item.usage_multiplier === undefined ? null : Number(item.usage_multiplier);
      const effective = multiplier === null ? Number(item.leverage) : source * multiplier;
      if (!Number.isFinite(effective) || effective <= 0) {
        fail(`adjustment produced a non-positive leverage: ${item.plan_id} / ${row.model_family}`);
      }

      row.source_leverage_exact = row.leverage_exact;
      row.source_leverage_published = row.leverage_published;
      row.source_leverage_min = row.leverage_min;
      row.source_leverage_max = row.leverage_max;
      row.leverage_exact = round(effective, 4);
      if (multiplier === null) {
        row.leverage_min = round(effective, 4);
        row.leverage_max = round(effective, 4);
      } else {
        row.leverage_min = scaleNumber(row.leverage_min, multiplier);
        row.leverage_max = scaleNumber(row.leverage_max, multiplier);
      }
      row.manual = item;
      row.manual_stale = isStaleSnapshot(item.source_snapshot, meta);
      report.push({
        planId: item.plan_id,
        family: item.model_family,
        before: round(source, 4),
        after: round(effective, 4),
        stale: row.manual_stale,
      });
    }
  }

  return report;
}

function applyAddPlans(models, rules, byFamily, meta, warnings) {
  const list = Array.isArray(rules) ? rules : [];
  const report = [];

  for (const rule of list) {
    validateAddRule(rule);
    const targets = models.filter((model) => model.family === rule.target_family);
    if (!targets.length) fail(`addPlans target has no matched model: ${rule.target_family}`);
    const effort = rule.effort || targets[0].tier || "max";
    const donorRows = byFamily.get(rule.from_family)?.get(effort);
    if (!donorRows || !donorRows.length) {
      fail(`addPlans donor has no rows: ${rule.from_family} / ${effort}`);
    }
    const donorById = new Map(buildPlans(donorRows).map((plan) => [plan.id, plan]));

    for (const target of targets) {
      for (const planId of rule.plan_ids) {
        const donor = donorById.get(planId);
        if (!donor) fail(`addPlans donor plan not found: ${rule.from_family} / ${planId}`);
        if (donor.legacy) fail(`addPlans donor plan is discontinued: ${planId}`);
        if (target.plans.some((plan) => plan.id === planId)) {
          warnings.push(`addPlans skipped existing ${planId} on ${target.family}`);
          continue;
        }

        const stale = isStaleSnapshot(rule.source_snapshot, meta);
        target.plans.push({
          ...donor,
          leveragePublished: null,
          leverageMin: null,
          leverageMax: null,
          offPeakLeverage: null,
          sourceCount: null,
          confidence: "推导值",
          sourceLeverage: donor.sourceLeverage ?? donor.leverage,
          manual: null,
          borrowed: true,
          borrowConfidence: rule.confidence,
          borrowedFrom: {
            family: rule.from_family,
            planId,
            effort,
            leverage: donor.leverage,
            confidence: donor.confidence,
          },
          borrowStale: stale,
          short: null,
        });
        report.push({
          target: target.family,
          from: rule.from_family,
          planId,
          leverage: donor.leverage,
          stale,
        });
      }
      recomputeModelSummary(target);
    }
  }

  return report;
}

function applyDisplayNames(models, display, warnings, allPlans) {
  const map = display && typeof display.plans === "object" && display.plans ? display.plans : {};
  const seen = new Map();
  const shortById = new Map();

  for (const plan of allPlans) {
    const configured = Object.prototype.hasOwnProperty.call(map, plan.id) ? map[plan.id] : null;
    const short = configured === null ? stripLegacy(plan.plan) : String(configured ?? "").trim();
    if (!short) fail(`empty short name for plan: ${plan.id}`);
    const previous = seen.get(short);
    if (previous && previous !== plan.id) {
      fail(`duplicate plan short name "${short}": ${previous} and ${plan.id}`);
    }
    seen.set(short, plan.id);
    shortById.set(plan.id, short);
    const width = displayWidth(short);
    if (!plan.legacy && width > 16) {
      warnings.push(`plan short name is ${width} columns wide: ${plan.id} -> ${short}`);
    }
  }

  for (const model of models) {
    for (const plan of model.plans) {
      const short = shortById.get(plan.id);
      if (!short) fail(`no display name resolved for plan: ${plan.id}`);
      plan.short = short;
    }
  }
}

function recomputeModelSummary(model) {
  const leverages = model.plans.map((plan) => plan.leverage).filter(Number.isFinite);
  const monthly = model.plans.map((plan) => plan.monthlyCny).filter(Number.isFinite);
  model.summary = {
    ...model.summary,
    planCount: model.plans.length,
    leverageMin: leverages.length ? round(Math.min(...leverages), 4) : null,
    leverageMax: leverages.length ? round(Math.max(...leverages), 4) : null,
    monthlyMin: monthly.length ? round(Math.min(...monthly), 2) : null,
    monthlyMax: monthly.length ? round(Math.max(...monthly), 2) : null,
  };
}

function normalizeManual(manual, stale) {
  if (!manual) return null;
  const multiplier = manual.usage_multiplier === undefined ? null : Number(manual.usage_multiplier);
  return {
    kind: multiplier === null ? "leverage" : "usage_multiplier",
    value: multiplier === null ? Number(manual.leverage) : multiplier,
    derivation: String(manual.derivation ?? ""),
    confidence: String(manual.confidence ?? ""),
    note: String(manual.note ?? ""),
    source: String(manual.source ?? ""),
    updated: String(manual.updated ?? ""),
    stale: Boolean(stale),
  };
}

function validateAdjustment(item) {
  if (!item || typeof item !== "object") fail("adjustment must be an object");
  if (!item.plan_id || !item.model_family) fail("adjustment needs plan_id and model_family");
  const hasMultiplier = item.usage_multiplier !== undefined;
  const hasLeverage = item.leverage !== undefined;
  if (hasMultiplier === hasLeverage) {
    fail(`adjustment ${item.plan_id} needs exactly one of usage_multiplier / leverage`);
  }
  const value = Number(hasMultiplier ? item.usage_multiplier : item.leverage);
  if (!Number.isFinite(value) || value <= 0) fail(`adjustment ${item.plan_id} has a non-positive value`);
  if (!["low", "medium", "high"].includes(String(item.confidence))) {
    fail(`adjustment ${item.plan_id} has invalid confidence`);
  }
  if (item.effort !== undefined && typeof item.effort !== "string") {
    fail(`adjustment ${item.plan_id} has invalid effort`);
  }
}

function validateAddRule(rule) {
  if (!rule || typeof rule !== "object") fail("addPlans rule must be an object");
  if (!rule.target_family || !rule.from_family) fail("addPlans rule needs target_family and from_family");
  if (!Array.isArray(rule.plan_ids) || !rule.plan_ids.length) fail(`addPlans ${rule.target_family} has no plan_ids`);
  if (new Set(rule.plan_ids).size !== rule.plan_ids.length) fail(`addPlans ${rule.target_family} repeats a plan_id`);
  for (const planId of rule.plan_ids) {
    if (typeof planId !== "string" || !planId) fail(`addPlans ${rule.target_family} has an invalid plan_id`);
  }
  if (!["low", "medium", "high"].includes(String(rule.confidence))) {
    fail(`addPlans ${rule.target_family} has invalid confidence`);
  }
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function scaleNumber(value, multiplier) {
  const num = finiteNumber(value);
  return num === null ? null : round(num * multiplier, 4);
}

function isStaleSnapshot(snapshot, meta) {
  if (!snapshot) return false;
  const current = String(meta?.source_page?.generated ?? "");
  return Boolean(current) && String(snapshot) !== current;
}

function stripLegacy(name) {
  return String(name ?? "")
    .replace(/\s*（老档）\s*/g, "")
    .trim();
}

function displayWidth(text) {
  let width = 0;
  for (const character of String(text)) {
    width += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/.test(
      character
    )
      ? 2
      : 1;
  }
  return width;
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

  // 状态文字带括号价格：Timeout(132.23) 表示这次运行超时，但按刊例价计费。
  // 语调复用 benchmark-domain.js 的同一份名单，页面与脚本不各认一套状态。
  const statusPrice = parseCodeV3StatusPrice(text);
  if (statusPrice) {
    const price = parseCurrencyValue(statusPrice.price);
    return {
      status: getCodeV3StatusTone(text) ?? "unknown",
      label: statusPrice.label,
      currency: price?.currency ?? null,
      listNative: round(price ? price.amount : null, 4),
      listCny: price ? round(convertCurrency(price.amount, price.currency, "CNY"), 4) : null,
    };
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
