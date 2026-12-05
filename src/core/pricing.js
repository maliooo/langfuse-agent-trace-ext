/**
 * Dedicated model pricing configuration & real-time cost calculator.
 * Supports Points/Credits, CNY (¥), and USD ($) display modes simultaneously on historical and live traces.
 */

import { DEFAULT_PRICING, cloneDefaultPricing } from './defaults.js';

const GENERIC_WIRE_PROVIDERS = new Set([
  '',
  'openai',
  'anthropic',
  'google',
  'google_genai',
  'vertex',
  'vertexai',
  'azure',
  'langchain',
  'unknown',
]);

export function parseStrictNonNegNumber(v) {
  if (typeof v === 'number') {
    return Number.isFinite(v) && v >= 0 ? v : null;
  }
  if (typeof v === 'string') {
    const trimmed = v.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
}

function readOptionalUnitPrice(item, camel1k, snake1k, camel1m, snake1m, defaultDivisor) {
  for (const [key, div] of [
    [camel1k, defaultDivisor],
    [snake1k, defaultDivisor],
    [camel1m, 1000],
    [snake1m, 1000],
  ]) {
    if (item[key] !== undefined && item[key] !== null) {
      const v = parseStrictNonNegNumber(item[key]);
      if (v !== null) return v / div;
    }
  }
  return null;
}

export function stripModelPrefix(model) {
  const s = String(model || '').trim();
  const idx = s.lastIndexOf('/');
  return idx >= 0 ? s.slice(idx + 1).trim() : s;
}

function effectivePriceSignature(r, defaultMultiplier = DEFAULT_PRICING.points.defaultMultiplier) {
  if (!r) return '';
  if (r.legacyZeroPending) return '__legacy_zero_pending__';
  const inP = r.inputPer1k !== null && r.inputPer1k !== undefined ? r.inputPer1k : null;
  const outP = r.outputPer1k !== null && r.outputPer1k !== undefined ? r.outputPer1k : null;
  const cr = r.cacheReadPer1k !== null && r.cacheReadPer1k !== undefined ? r.cacheReadPer1k : inP;
  const cw = r.cacheWritePer1k !== null && r.cacheWritePer1k !== undefined ? r.cacheWritePer1k : inP;
  const re = r.reasoningPer1k !== null && r.reasoningPer1k !== undefined ? r.reasoningPer1k : outP;
  const mult = r.profitMultiplier !== null && r.profitMultiplier !== undefined ? r.profitMultiplier : defaultMultiplier;
  return `${inP}|${outP}|${cr}|${cw}|${re}|${mult}`;
}

export const PRICING_SCHEMA_VERSION = 2;

export function normalizePricingConfig(
  raw,
  { strictCurrency = false, migrateLegacyZeroOptionals = false, stripLegacyPending = false } = {},
) {
  const base = cloneDefaultPricing();
  if (!raw) return { ...base, version: PRICING_SCHEMA_VERSION };

  const isBareArray = Array.isArray(raw);
  const obj = isBareArray ? { models: raw } : (typeof raw === 'object' ? raw : {});
  const unit = String(obj.unit || base.unit || 'per_1k').toLowerCase() === 'per_1m' ? 'per_1m' : 'per_1k';
  const defaultDivisor = unit === 'per_1m' ? 1000 : 1;

  const explicitCurrency = !isBareArray && obj.currency !== undefined && obj.currency !== null && String(obj.currency).trim() !== ''
    ? String(obj.currency).trim().toUpperCase()
    : '';
  if (strictCurrency && explicitCurrency && explicitCurrency !== 'CNY' && explicitCurrency !== 'USD') {
    throw new Error(`暂不支持计费币种 "${explicitCurrency}"，仅支持 CNY 或 USD`);
  }
  const rawCurrency = explicitCurrency || String(base.currency || 'CNY').trim().toUpperCase() || 'CNY';
  const currency = rawCurrency === 'USD' ? 'USD' : 'CNY';
  const symbol = String(obj.symbol || (currency === 'USD' ? '$' : '¥')).trim() || (currency === 'USD' ? '$' : '¥');
  const usdToCnyRaw = parseStrictNonNegNumber(obj.usdToCny ?? obj.usd_to_cny ?? base.usdToCny);
  const usdToCny = usdToCnyRaw !== null && usdToCnyRaw > 0 ? usdToCnyRaw : DEFAULT_PRICING.usdToCny;
  const updatedAt = obj.updatedAt ? String(obj.updatedAt) : '';

  const rawPts = obj.points && typeof obj.points === 'object' ? obj.points : {};
  const ptsUnitRaw = parseStrictNonNegNumber(rawPts.unitPriceCny ?? rawPts.unit_price_cny ?? obj.pointsUnitPriceCny ?? base.points.unitPriceCny);
  const ptsMultRaw = parseStrictNonNegNumber(rawPts.defaultMultiplier ?? rawPts.default_multiplier ?? obj.defaultProfitMultiplier);
  const points = {
    label: String(rawPts.label || base.points.label || '点数').trim() || '点数',
    unitPriceCny: ptsUnitRaw !== null && ptsUnitRaw > 0 ? ptsUnitRaw : DEFAULT_PRICING.points.unitPriceCny,
    defaultMultiplier: ptsMultRaw !== null ? ptsMultRaw : DEFAULT_PRICING.points.defaultMultiplier,
  };

  // Legacy v1 normalized storage persisted ALL omitted unit prices (both base input/output and optional
  // cache/reasoning prices) as 0; when loading legacy v1 storage on upgrade, migrate 0 back to null so
  // omitted v1 prices never fabricate $0 and override real native costs (v2 explicit 0 remains preserved).
  const shouldMigrateLegacyZero = Boolean(migrateLegacyZeroOptionals && !isBareArray && Number(obj.version || 1) < PRICING_SCHEMA_VERSION);
  const migrateOpt = (v) => (shouldMigrateLegacyZero && v === 0 ? null : v);

  const rawModels = Array.isArray(obj.models) ? obj.models : [];
  const dedup = new Map();
  const order = [];

  for (const item of rawModels) {
    if (!item || typeof item !== 'object') continue;
    if (item.enabled === 0 || item.enabled === false) continue;
    const model = String(item.model || item.modelName || '').trim();
    if (!model) continue;
    const provider = String(item.provider || '').trim();
    const profitMultiplier = parseStrictNonNegNumber(item.profitMultiplier ?? item.profit_multiplier);
    const preInput = readOptionalUnitPrice(item, 'inputPer1k', 'input_per_1k', 'inputPer1m', 'input_per_1m', defaultDivisor);
    const preOutput = readOptionalUnitPrice(item, 'outputPer1k', 'output_per_1k', 'outputPer1m', 'output_per_1m', defaultDivisor);
    const preCacheRead = readOptionalUnitPrice(item, 'cacheReadPer1k', 'cache_read_per_1k', 'cacheReadPer1m', 'cache_read_per_1m', defaultDivisor);
    const preCacheWrite = readOptionalUnitPrice(item, 'cacheWritePer1k', 'cache_write_per_1k', 'cacheWritePer1m', 'cache_write_per_1m', defaultDivisor);
    const preReasoning = readOptionalUnitPrice(item, 'reasoningPer1k', 'reasoning_per_1k', 'reasoningPer1m', 'reasoning_per_1m', defaultDivisor);
    const rawInput = migrateOpt(preInput);
    const rawOutput = migrateOpt(preOutput);
    const rawCacheRead = migrateOpt(preCacheRead);
    const rawCacheWrite = migrateOpt(preCacheWrite);
    const rawReasoning = migrateOpt(preReasoning);
    const allPricesNull =
      rawInput === null &&
      rawOutput === null &&
      rawCacheRead === null &&
      rawCacheWrite === null &&
      rawReasoning === null;
    const hadLegacyZeroPrice =
      shouldMigrateLegacyZero &&
      (preInput === 0 || preOutput === 0 || preCacheRead === 0 || preCacheWrite === 0 || preReasoning === 0);
    const keepLegacyZeroPending =
      allPricesNull &&
      !stripLegacyPending &&
      (hadLegacyZeroPrice || item.legacyZeroPending === true);
    // Skip price-less model rows (e.g. `{"model":"B"}` with NO unit prices at all) so they never fabricate $0 and mask real native costs!
    // Exception: preserve legacy v1 all-zero migrated rows with `legacyZeroPending: true` so their provider/model identity
    // blocks fallback to another provider's rule while still deferring to native cost / unmatched!
    if (allPricesNull && !keepLegacyZeroPending) {
      continue;
    }
    const row = {
      provider,
      model,
      label: item.label ? String(item.label).trim() : '',
      matchPattern: item.matchPattern || item.match_pattern ? String(item.matchPattern || item.match_pattern).trim() : '',
      inputPer1k: rawInput,
      outputPer1k: rawOutput,
      cacheReadPer1k: rawCacheRead,
      cacheWritePer1k: rawCacheWrite,
      reasoningPer1k: rawReasoning,
      ...(keepLegacyZeroPending ? { legacyZeroPending: true } : {}),
      ...(profitMultiplier !== null ? { profitMultiplier } : {}),
    };
    const key = `${provider.toLowerCase()}::${model.toLowerCase()}`;
    if (!dedup.has(key)) order.push(key);
    dedup.set(key, row);
  }

  return {
    version: PRICING_SCHEMA_VERSION,
    currency,
    symbol,
    usdToCny,
    unit: 'per_1k',
    points,
    ...(updatedAt ? { updatedAt } : {}),
    models: order.map((k) => dedup.get(k)),
  };
}

export function isPricingPopulated(pricing) {
  return Boolean(pricing && Array.isArray(pricing.models) && pricing.models.length > 0);
}

export function parsePricingJsonText(text) {
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('计费 JSON 内容为空');
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`计费 JSON 格式解析失败：${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('计费 JSON 必须是对象（含 models 数组）或模型单价数组');
  }
  // Allow valid migrated v2 `legacyZeroPending: true` placeholder rows (all 5 prices null) to round-trip
  // through JSON export/re-import so provider/model identity continues to block cross-provider fallback;
  // any explicit numeric price (including 0) clears legacyZeroPending and bills normally.
  const normalized = normalizePricingConfig(parsed, { strictCurrency: true });
  if (!isPricingPopulated(normalized)) {
    throw new Error('计费 JSON 中未解析到有效的 models 单价行');
  }
  return normalized;
}

export function resolveModelPrice(pricing, { provider = '', model = '' } = {}) {
  if (!isPricingPopulated(pricing)) return { rule: null, matchedBy: 'unmatched' };
  const models = pricing.models;
  const defMult = pricing.points?.defaultMultiplier ?? DEFAULT_PRICING.points.defaultMultiplier;
  const sigOf = (r) => effectivePriceSignature(r, defMult);
  const normProv = String(provider || '').trim().toLowerCase();
  const normModel = String(model || '').trim().toLowerCase();
  const bareModel = stripModelPrefix(normModel);

  const defaultRow =
    models.find((r) => r.provider.toLowerCase() === 'default' && r.model.toLowerCase() === 'default') || null;
  const nonDefault = models.filter(
    (r) => !(r.provider.toLowerCase() === 'default' && r.model.toLowerCase() === 'default'),
  );

  if (normModel) {
    let ambiguousProviderMatch = false;
    if (normProv) {
      const exact = nonDefault.find(
        (r) => r.provider.toLowerCase() === normProv && r.model.toLowerCase() === normModel,
      );
      if (exact) return { rule: exact, matchedBy: 'exact' };

      const provBareMatches = nonDefault.filter(
        (r) =>
          r.provider.toLowerCase() === normProv &&
          stripModelPrefix(r.model.toLowerCase()) === bareModel,
      );
      if (provBareMatches.length === 1) {
        return { rule: provBareMatches[0], matchedBy: 'provider_bare' };
      }
      if (provBareMatches.length > 1) {
        const sigs = new Set(provBareMatches.map(sigOf));
        if (sigs.size === 1) {
          return { rule: provBareMatches[0], matchedBy: 'provider_bare' };
        }
        // Known provider has conflicting prices for this bare model: do NOT fall back to another provider's rule
        ambiguousProviderMatch = true;
      }
    }

    if (!ambiguousProviderMatch) {
      const sameModel = nonDefault.filter((r) => r.model.toLowerCase() === normModel);
      if (sameModel.length === 1) {
        return { rule: sameModel[0], matchedBy: 'model' };
      }
      if (sameModel.length > 1) {
        const sigs = new Set(sameModel.map(sigOf));
        if (sigs.size === 1) {
          return { rule: sameModel[0], matchedBy: 'model' };
        }
        if (GENERIC_WIRE_PROVIDERS.has(normProv)) {
          const genericRow = sameModel.find((r) => !r.provider);
          if (genericRow) return { rule: genericRow, matchedBy: 'model' };
        }
      }

      const sameBare = nonDefault.filter((r) => stripModelPrefix(r.model.toLowerCase()) === bareModel);
      if (sameBare.length === 1) {
        return { rule: sameBare[0], matchedBy: 'bare_model' };
      }
      if (sameBare.length > 1) {
        const sigs = new Set(sameBare.map(sigOf));
        if (sigs.size === 1) {
          return { rule: sameBare[0], matchedBy: 'bare_model' };
        }
      }

      for (const r of nonDefault) {
        if (!r.matchPattern) continue;
        try {
          const re = new RegExp(r.matchPattern, 'i');
          if (re.test(model) || (normProv && re.test(`${provider}/${model}`))) {
            return { rule: r, matchedBy: 'pattern' };
          }
        } catch {
          // ignore invalid regex
        }
      }
    }
  }

  if (defaultRow) {
    return { rule: defaultRow, matchedBy: 'default' };
  }
  return { rule: null, matchedBy: 'unmatched' };
}

function toCnyAndUsd(amount, baseCurrency, usdToCny) {
  if (baseCurrency === 'USD') {
    return { cny: amount * usdToCny, usd: amount };
  }
  return { cny: amount, usd: amount / usdToCny };
}

function scaleBreakdown(b, factor) {
  return {
    input: b.input * factor,
    cacheRead: b.cacheRead * factor,
    cacheWrite: b.cacheWrite * factor,
    output: b.output * factor,
    reasoning: b.reasoning * factor,
  };
}

/**
 * Calculate cost for a single LLM generation step across CNY, USD, and Points.
 */
export function calculateGenerationCost(gen, pricing, { defaultProvider = '' } = {}) {
  const cfg = normalizePricingConfig(pricing);
  const usage = gen?.usage || null;
  const input = Math.max(0, Number(usage?.input || 0));
  const output = Math.max(0, Number(usage?.output || 0));
  const cacheRead = Math.max(0, Number(usage?.cacheRead || 0));
  const cacheWrite = Math.max(0, Number(usage?.cacheWrite || 0));
  const reasoning = Math.max(0, Number(usage?.reasoning || 0));
  const reportedTotalTokens = Math.max(0, Number(usage?.total || 0));
  const hasExplicitUsageData =
    usage?.hasUsageData === false
      ? false
      : usage?.hasUsageData === true
        ? true
        : Boolean(
            usage &&
            typeof usage === 'object' &&
            (parseStrictNonNegNumber(usage.input) !== null ||
              parseStrictNonNegNumber(usage.output) !== null ||
              parseStrictNonNegNumber(usage.cacheRead) !== null ||
              parseStrictNonNegNumber(usage.cacheWrite) !== null ||
              parseStrictNonNegNumber(usage.reasoning) !== null ||
              parseStrictNonNegNumber(usage.total) !== null),
          );
  const legacyNativeCost = parseStrictNonNegNumber(gen?.langfuseCost ?? usage?.langfuseCost);
  const rawLfExplicit =
    gen?.hasNativeCost === true
      ? legacyNativeCost
      : gen?.hasNativeCost === false
        ? null
        : ((legacyNativeCost !== null && legacyNativeCost > 0 ? legacyNativeCost : null) ??
           parseStrictNonNegNumber(gen?.langfuseCostDetails?.total));
  const hasExplicitNativeCost = rawLfExplicit !== null;
  const lfRawCost = hasExplicitNativeCost ? rawLfExplicit : 0;
  const lfCostCurrency = String(gen?.langfuseCostCurrency || '').trim().toUpperCase();

  const { rule, matchedBy } = resolveModelPrice(cfg, {
    provider: gen?.provider || defaultProvider || '',
    model: gen?.model || '',
  });

  const isStrongLocalMatch =
    Boolean(rule) && matchedBy !== 'default' && matchedBy !== 'unmatched';
  const mult = rule?.profitMultiplier !== undefined && rule?.profitMultiplier !== null
    ? rule.profitMultiplier
    : cfg.points.defaultMultiplier;
  const ptsUnit = cfg.points.unitPriceCny;
  const ptsFactor = ptsUnit > 0 ? mult / ptsUnit : 0;

  const inP = rule && rule.inputPer1k !== undefined && rule.inputPer1k !== null ? rule.inputPer1k : null;
  const outP = rule && rule.outputPer1k !== undefined && rule.outputPer1k !== null ? rule.outputPer1k : null;
  const crP = rule
    ? (rule.cacheReadPer1k !== null && rule.cacheReadPer1k !== undefined ? rule.cacheReadPer1k : inP)
    : null;
  const cwP = rule
    ? (rule.cacheWritePer1k !== null && rule.cacheWritePer1k !== undefined ? rule.cacheWritePer1k : inP)
    : null;
  const reP = rule
    ? (rule.reasoningPer1k !== null && rule.reasoningPer1k !== undefined ? rule.reasoningPer1k : outP)
    : null;

  // Only price locally when:
  // 1. The matched rule is NOT a legacy-v1 all-zero placeholder (`legacyZeroPending`),
  // 2. Actual usage data was reported (`hasExplicitUsageData`) AND explicit total aligns with normalized buckets
  //    (both `total > billableTokens` and `total < billableTokens` indicate unaligned/incomplete buckets!), AND
  // 3. Every non-zero token bucket in this call has a valid explicit or fallback unit price.
  const billableTokens = input + output + cacheRead + cacheWrite + reasoning;
  const hasExplicitTotal = parseStrictNonNegNumber(usage?.total) !== null;
  const hasInconsistentTotal =
    usage?.hasInconsistentTotal === true ||
    (usage?.hasInconsistentTotal !== false && hasExplicitTotal && reportedTotalTokens !== billableTokens);
  const hasInsufficientUsage = !hasExplicitUsageData || hasInconsistentTotal;
  const ruleCoversAllNonZeroBuckets = Boolean(
    rule &&
    !rule.legacyZeroPending &&
    !hasInsufficientUsage &&
    (input <= 0 || inP !== null) &&
    (output <= 0 || outP !== null) &&
    (cacheRead <= 0 || crP !== null) &&
    (cacheWrite <= 0 || cwP !== null) &&
    (reasoning <= 0 || reP !== null),
  );

  const useLocalRule =
    ruleCoversAllNonZeroBuckets &&
    ((isStrongLocalMatch && (billableTokens > 0 || !hasExplicitNativeCost)) ||
      (rule && matchedBy === 'default' && !hasExplicitNativeCost));

  if (useLocalRule) {
    const rawB = {
      input: input > 0 ? (input * inP) / 1000 : 0,
      cacheRead: cacheRead > 0 ? (cacheRead * crP) / 1000 : 0,
      cacheWrite: cacheWrite > 0 ? (cacheWrite * cwP) / 1000 : 0,
      output: output > 0 ? (output * outP) / 1000 : 0,
      reasoning: reasoning > 0 ? (reasoning * reP) / 1000 : 0,
    };
    const totalRaw = rawB.input + rawB.cacheRead + rawB.cacheWrite + rawB.output + rawB.reasoning;
    const savedRaw =
      cacheRead > 0 && inP !== null && crP !== null && crP < inP ? (cacheRead * (inP - crP)) / 1000 : 0;

    const toCnyFactor = cfg.currency === 'USD' ? cfg.usdToCny : 1;
    const toUsdFactor = cfg.currency === 'USD' ? 1 : 1 / cfg.usdToCny;
    const { cny: costCny, usd: costUsd } = toCnyAndUsd(totalRaw, cfg.currency, cfg.usdToCny);
    const { cny: savedCny, usd: savedUsd } = toCnyAndUsd(savedRaw, cfg.currency, cfg.usdToCny);

    const breakdownCny = scaleBreakdown(rawB, toCnyFactor);
    const breakdownUsd = scaleBreakdown(rawB, toUsdFactor);
    const breakdownPoints = scaleBreakdown(breakdownCny, ptsFactor);

    return {
      hasCost: true,
      cost: totalRaw,
      costCny,
      costUsd,
      points: costCny * ptsFactor,
      pointsLabel: cfg.points.label,
      profitMultiplier: mult,
      currency: cfg.currency,
      symbol: cfg.symbol,
      savedByCache: savedRaw,
      savedByCacheCny: savedCny,
      savedByCacheUsd: savedUsd,
      savedByCachePoints: savedCny * ptsFactor,
      breakdown: rawB,
      breakdownCny,
      breakdownUsd,
      breakdownPoints,
      source: 'local_pricing',
      matchedBy,
      rule,
    };
  }

  if (hasExplicitNativeCost) {
    // Honor explicit currency: omitted defaults to USD (Langfuse convention); explicit CNY/USD convert normally;
    // any explicit unsupported currency (e.g. EUR) is rejected rather than silently converted as USD.
    if (lfCostCurrency && lfCostCurrency !== 'CNY' && lfCostCurrency !== 'USD') {
      const zeroB = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
      return {
        hasCost: false,
        cost: 0,
        costCny: 0,
        costUsd: 0,
        points: 0,
        pointsLabel: cfg.points.label,
        profitMultiplier: mult,
        currency: lfCostCurrency,
        symbol: cfg.symbol,
        unsupportedCurrency: lfCostCurrency,
        savedByCache: 0,
        savedByCacheCny: 0,
        savedByCacheUsd: 0,
        savedByCachePoints: 0,
        breakdown: zeroB,
        breakdownCny: zeroB,
        breakdownUsd: zeroB,
        breakdownPoints: zeroB,
        source: 'unsupported_currency',
        matchedBy: 'unsupported_currency',
        rule: null,
      };
    }
    const isNativeCny = lfCostCurrency === 'CNY';
    const hasLocalCny = isPricingPopulated(cfg) && cfg.currency === 'CNY';
    const costCny = isNativeCny ? lfRawCost : lfRawCost * cfg.usdToCny;
    const costUsd = isNativeCny ? lfRawCost / cfg.usdToCny : lfRawCost;
    const cost = (hasLocalCny || isNativeCny) ? costCny : costUsd;
    const currency = (hasLocalCny || isNativeCny) ? 'CNY' : 'USD';
    const symbol = currency === cfg.currency ? cfg.symbol : (currency === 'CNY' ? '¥' : '$');
    const zeroB = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
    return {
      hasCost: true,
      cost,
      costCny,
      costUsd,
      points: costCny * ptsFactor,
      pointsLabel: cfg.points.label,
      profitMultiplier: mult,
      currency,
      symbol,
      savedByCache: 0,
      savedByCacheCny: 0,
      savedByCacheUsd: 0,
      savedByCachePoints: 0,
      breakdown: zeroB,
      breakdownCny: zeroB,
      breakdownUsd: zeroB,
      breakdownPoints: zeroB,
      source: 'langfuse',
      matchedBy: 'langfuse',
      rule: null,
    };
  }

  const zeroB = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
  const unpricedReason =
    Boolean(rule && !rule.legacyZeroPending) && hasInsufficientUsage
      ? 'insufficient_usage'
      : 'missing_price';
  return {
    hasCost: false,
    cost: 0,
    costCny: 0,
    costUsd: 0,
    points: 0,
    pointsLabel: cfg.points.label,
    profitMultiplier: mult,
    currency: cfg.currency,
    symbol: cfg.symbol,
    savedByCache: 0,
    savedByCacheCny: 0,
    savedByCacheUsd: 0,
    savedByCachePoints: 0,
    breakdown: zeroB,
    breakdownCny: zeroB,
    breakdownUsd: zeroB,
    breakdownPoints: zeroB,
    source: 'none',
    matchedBy: 'unmatched',
    unpricedReason,
    rule: null,
  };
}

/**
 * Aggregate cost across one or more parsed conversations (including nested subagents).
 */
export function calculateConversationsCost(conversations, pricing) {
  const cfg = normalizePricingConfig(pricing);
  const list = Array.isArray(conversations) ? conversations : [conversations].filter(Boolean);

  let totalCostCny = 0;
  let totalCostUsd = 0;
  let totalPointsRaw = 0;
  let savedByCacheCny = 0;
  let savedByCacheUsd = 0;
  let savedByCachePointsRaw = 0;
  let hasCost = false;
  let sawLocalPricing = false;
  let sawNativeCny = false;
  let sawNativeUsd = false;
  let usedDefaultFallback = false;
  const breakdownCny = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
  const breakdownUsd = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
  const breakdownPoints = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
  const tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, total: 0 };
  const byModelMap = new Map();
  const perStep = [];
  const unmatchedSet = new Set();
  const missingPriceSet = new Set();
  const insufficientUsageSet = new Set();
  const unsupportedCurrencies = new Set();
  let totalUnmatchedCalls = 0;
  let totalMissingPriceCalls = 0;
  let totalInsufficientUsageCalls = 0;

  function addBreakdown(target, src) {
    target.input += src.input;
    target.cacheRead += src.cacheRead;
    target.cacheWrite += src.cacheWrite;
    target.output += src.output;
    target.reasoning += src.reasoning;
  }

  function walkConversation(conv, traceLabel) {
    if (!conv || !Array.isArray(conv.steps)) return;
    const defaultProvider = conv.traceMeta?.providerHint || '';
    for (const step of conv.steps) {
      const g = step.generation;
      if (g) {
        const res = calculateGenerationCost(g, cfg, { defaultProvider });
        const u = g.usage || {};
        tokens.input += Number(u.input || 0);
        tokens.cacheRead += Number(u.cacheRead || 0);
        tokens.cacheWrite += Number(u.cacheWrite || 0);
        tokens.output += Number(u.output || 0);
        tokens.reasoning += Number(u.reasoning || 0);
        tokens.total += Number(u.total || 0);

        if (res.hasCost) {
          hasCost = true;
          totalCostCny += res.costCny;
          totalCostUsd += res.costUsd;
          totalPointsRaw += res.points;
          savedByCacheCny += res.savedByCacheCny;
          savedByCacheUsd += res.savedByCacheUsd;
          savedByCachePointsRaw += res.savedByCachePoints;
          if (res.source === 'local_pricing') sawLocalPricing = true;
          else if (res.currency === 'CNY') sawNativeCny = true;
          else sawNativeUsd = true;
          addBreakdown(breakdownCny, res.breakdownCny);
          addBreakdown(breakdownUsd, res.breakdownUsd);
          addBreakdown(breakdownPoints, res.breakdownPoints);
        }
        if (res.matchedBy === 'default') usedDefaultFallback = true;
        if (res.unsupportedCurrency) unsupportedCurrencies.add(res.unsupportedCurrency);
        if (res.matchedBy === 'unmatched') {
          const mLabel = g.model ? (g.provider ? `${g.provider}/${g.model}` : g.model) : '(unknown)';
          unmatchedSet.add(mLabel);
          if (res.unpricedReason === 'insufficient_usage') {
            insufficientUsageSet.add(mLabel);
          } else {
            missingPriceSet.add(mLabel);
          }
        }

        const key = `${g.provider || ''}::${g.model || '(unknown)'}`;
        if (!byModelMap.has(key)) {
          byModelMap.set(key, {
            provider: g.provider || '',
            model: g.model || '(unknown)',
            label: res.rule?.label || '',
            calls: 0,
            pricedCalls: 0,
            unmatchedCalls: 0,
            missingPriceCalls: 0,
            insufficientUsageCalls: 0,
            unpricedCurrencyCalls: 0,
            unsupportedCurrenciesSet: new Set(),
            tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, total: 0 },
            cost: 0,
            costCny: 0,
            costUsd: 0,
            points: 0,
            pointsCeil: 0,
            savedByCache: 0,
            savedByCacheCny: 0,
            savedByCacheUsd: 0,
            savedByCachePoints: 0,
            profitMultiplier: res.profitMultiplier,
            matchedBy: res.matchedBy,
            source: res.source,
            rule: res.rule,
          });
        }
        const entry = byModelMap.get(key);
        entry.calls += 1;
        if (res.hasCost) entry.pricedCalls += 1;
        else if (res.unsupportedCurrency) {
          entry.unpricedCurrencyCalls += 1;
          entry.unsupportedCurrenciesSet.add(res.unsupportedCurrency);
        } else {
          entry.unmatchedCalls += 1;
          totalUnmatchedCalls += 1;
          if (res.unpricedReason === 'insufficient_usage') {
            entry.insufficientUsageCalls += 1;
            totalInsufficientUsageCalls += 1;
          } else {
            entry.missingPriceCalls += 1;
            totalMissingPriceCalls += 1;
          }
        }
        entry.tokens.input += Number(u.input || 0);
        entry.tokens.cacheRead += Number(u.cacheRead || 0);
        entry.tokens.cacheWrite += Number(u.cacheWrite || 0);
        entry.tokens.output += Number(u.output || 0);
        entry.tokens.reasoning += Number(u.reasoning || 0);
        entry.tokens.total += Number(u.total || 0);
        entry.cost += res.cost;
        entry.costCny += res.costCny;
        entry.costUsd += res.costUsd;
        entry.points += res.points;
        entry.pointsCeil = entry.points > 0 ? Math.ceil(entry.points) : 0;
        entry.savedByCache += res.savedByCache;
        entry.savedByCacheCny += res.savedByCacheCny;
        entry.savedByCacheUsd += res.savedByCacheUsd;
        entry.savedByCachePoints += res.savedByCachePoints;

        perStep.push({
          traceId: conv.traceId,
          traceLabel,
          stepIndex: step.stepIndex,
          model: g.model || '',
          provider: g.provider || '',
          tokens: {
            input: Number(u.input || 0),
            cacheRead: Number(u.cacheRead || 0),
            cacheWrite: Number(u.cacheWrite || 0),
            output: Number(u.output || 0),
            reasoning: Number(u.reasoning || 0),
            total: Number(u.total || 0),
          },
          ...res,
        });
      }

      for (const tool of step.tools || []) {
        if (tool.subagentConversation) {
          walkConversation(tool.subagentConversation, `${traceLabel} › ${tool.name}`);
        }
      }
    }
  }

  const distinctTurns = new Set(list.map((c) => c.turnNum).filter((n) => n != null));
  const multiTurn = distinctTurns.size > 1;
  list.forEach((conv, idx) => {
    const roleLbl = conv.opening?.roleLabel || `Trace ${idx + 1}`;
    const lbl = multiTurn && conv.turnNum != null ? `第${conv.turnNum}轮 · ${roleLbl}` : roleLbl;
    walkConversation(conv, lbl);
  });

  // Pick one consistent summary currency (never sum USD + CNY raw numbers)
  let currency = cfg.currency;
  if (!sawLocalPricing && hasCost) {
    if (sawNativeCny && !sawNativeUsd) currency = 'CNY';
    else if (sawNativeUsd && !sawNativeCny) currency = 'USD';
    else currency = isPricingPopulated(cfg) ? cfg.currency : 'USD';
  }
  const symbol = currency === cfg.currency ? cfg.symbol : (currency === 'USD' ? '$' : '¥');
  const totalCost = currency === 'USD' ? totalCostUsd : totalCostCny;
  const savedByCache = currency === 'USD' ? savedByCacheUsd : savedByCacheCny;
  const breakdown = currency === 'USD' ? breakdownUsd : breakdownCny;

  const byModel = Array.from(byModelMap.values())
    .map((entry) => {
      const { unsupportedCurrenciesSet, ...rest } = entry;
      return {
        ...rest,
        unsupportedCurrencies: Array.from(unsupportedCurrenciesSet),
        cost: currency === 'USD' ? entry.costUsd : entry.costCny,
        savedByCache: currency === 'USD' ? entry.savedByCacheUsd : entry.savedByCacheCny,
      };
    })
    .sort((a, b) => b.costCny - a.costCny);
  return {
    hasCost,
    totalCost,
    totalCostCny,
    totalCostUsd,
    totalPoints: totalPointsRaw > 0 ? Math.ceil(totalPointsRaw) : 0,
    totalPointsRaw,
    pointsLabel: cfg.points.label,
    pointsConfig: cfg.points,
    usdToCny: cfg.usdToCny,
    savedByCache,
    savedByCacheCny,
    savedByCacheUsd,
    savedByCachePoints: savedByCachePointsRaw > 0 ? Math.round(savedByCachePointsRaw) : 0,
    savedByCachePointsRaw,
    currency,
    symbol,
    breakdown,
    breakdownCny,
    breakdownUsd,
    breakdownPoints,
    tokens,
    byModel,
    perStep,
    unmatchedModels: Array.from(unmatchedSet),
    missingPriceModels: Array.from(missingPriceSet),
    insufficientUsageModels: Array.from(insufficientUsageSet),
    unmatchedCalls: totalUnmatchedCalls,
    missingPriceCalls: totalMissingPriceCalls,
    insufficientUsageCalls: totalInsufficientUsageCalls,
    unsupportedCurrencies: Array.from(unsupportedCurrencies),
    usedDefaultFallback,
    pricingLoaded: isPricingPopulated(cfg),
    pricingModelCount: cfg.models.length,
  };
}

export function formatCost(amount, symbol = '¥') {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) return `${symbol}0.00`;
  if (n < 0.0001) return `${symbol}${n.toFixed(5)}`;
  if (n < 1) return `${symbol}${n.toFixed(4)}`;
  if (n < 100) return `${symbol}${n.toFixed(3)}`;
  return `${symbol}${n.toFixed(2)}`;
}

export function formatPoints(pts, label = '点数', { ceil = false } = {}) {
  const n = Number(pts);
  if (!Number.isFinite(n) || n <= 0) return `0 ${label}`;
  if (ceil) return `${Math.ceil(n).toLocaleString('en-US')} ${label}`;
  if (n >= 100) return `${Math.round(n).toLocaleString('en-US')} ${label}`;
  if (n >= 10) return `${n.toFixed(1)} ${label}`;
  if (n >= 0.1) return `${n.toFixed(2)} ${label}`;
  return `${n.toFixed(3)} ${label}`;
}

export function formatCostByMode(item, mode = 'points', { isTotal = false, pointsLabel = '' } = {}) {
  const lbl = pointsLabel || item?.pointsLabel || '点数';
  if (mode === 'usd') {
    const val = isTotal ? (item?.totalCostUsd ?? item?.costUsd ?? 0) : (item?.costUsd ?? 0);
    return formatCost(val, '$');
  }
  if (mode === 'cny') {
    const val = isTotal ? (item?.totalCostCny ?? item?.costCny ?? item?.totalCost ?? item?.cost ?? 0) : (item?.costCny ?? item?.cost ?? 0);
    return formatCost(val, '¥');
  }
  const pts = isTotal ? (item?.totalPointsRaw ?? item?.points ?? 0) : (item?.points ?? 0);
  return formatPoints(pts, lbl, { ceil: isTotal });
}
