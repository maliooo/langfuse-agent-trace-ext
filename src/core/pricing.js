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

function toNonNegNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function toOptionalNonNeg(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function readUnitPrice(item, camel1k, snake1k, camel1m, snake1m, defaultDivisor) {
  if (item[camel1k] !== undefined && item[camel1k] !== null) return toNonNegNumber(item[camel1k]) / defaultDivisor;
  if (item[snake1k] !== undefined && item[snake1k] !== null) return toNonNegNumber(item[snake1k]) / defaultDivisor;
  if (item[camel1m] !== undefined && item[camel1m] !== null) return toNonNegNumber(item[camel1m]) / 1000;
  if (item[snake1m] !== undefined && item[snake1m] !== null) return toNonNegNumber(item[snake1m]) / 1000;
  return 0;
}

export function stripModelPrefix(model) {
  const s = String(model || '').trim();
  const idx = s.lastIndexOf('/');
  return idx >= 0 ? s.slice(idx + 1).trim() : s;
}

function priceSignature(r) {
  return `${r.inputPer1k}|${r.outputPer1k}|${r.cacheReadPer1k}|${r.cacheWritePer1k}|${r.reasoningPer1k}|${r.profitMultiplier ?? ''}`;
}

export function normalizePricingConfig(raw) {
  const base = cloneDefaultPricing();
  if (!raw) return base;

  const isBareArray = Array.isArray(raw);
  const obj = isBareArray ? { models: raw } : (typeof raw === 'object' ? raw : {});
  const unit = String(obj.unit || base.unit || 'per_1k').toLowerCase() === 'per_1m' ? 'per_1m' : 'per_1k';
  const defaultDivisor = unit === 'per_1m' ? 1000 : 1;

  const currency = String(obj.currency || base.currency || 'CNY').trim().toUpperCase() || 'CNY';
  const symbol = String(obj.symbol || (currency === 'USD' ? '$' : '¥')).trim() || '¥';
  const usdToCnyRaw = Number(obj.usdToCny ?? obj.usd_to_cny ?? base.usdToCny);
  const usdToCny = Number.isFinite(usdToCnyRaw) && usdToCnyRaw > 0 ? usdToCnyRaw : DEFAULT_PRICING.usdToCny;
  const updatedAt = obj.updatedAt ? String(obj.updatedAt) : '';

  const rawPts = obj.points && typeof obj.points === 'object' ? obj.points : {};
  const ptsUnitRaw = Number(rawPts.unitPriceCny ?? rawPts.unit_price_cny ?? obj.pointsUnitPriceCny ?? base.points.unitPriceCny);
  const ptsMultRaw = toOptionalNonNeg(rawPts.defaultMultiplier ?? rawPts.default_multiplier ?? obj.defaultProfitMultiplier);
  const points = {
    label: String(rawPts.label || base.points.label || '点数').trim() || '点数',
    unitPriceCny: Number.isFinite(ptsUnitRaw) && ptsUnitRaw > 0 ? ptsUnitRaw : DEFAULT_PRICING.points.unitPriceCny,
    defaultMultiplier: ptsMultRaw !== null ? ptsMultRaw : DEFAULT_PRICING.points.defaultMultiplier,
  };

  const rawModels = Array.isArray(obj.models) ? obj.models : [];
  const dedup = new Map();
  const order = [];

  for (const item of rawModels) {
    if (!item || typeof item !== 'object') continue;
    if (item.enabled === 0 || item.enabled === false) continue;
    const model = String(item.model || item.modelName || '').trim();
    if (!model) continue;
    const provider = String(item.provider || '').trim();
    const profitMultiplier = toOptionalNonNeg(item.profitMultiplier ?? item.profit_multiplier);
    const row = {
      provider,
      model,
      label: item.label ? String(item.label).trim() : '',
      matchPattern: item.matchPattern || item.match_pattern ? String(item.matchPattern || item.match_pattern).trim() : '',
      inputPer1k: readUnitPrice(item, 'inputPer1k', 'input_per_1k', 'inputPer1m', 'input_per_1m', defaultDivisor),
      outputPer1k: readUnitPrice(item, 'outputPer1k', 'output_per_1k', 'outputPer1m', 'output_per_1m', defaultDivisor),
      cacheReadPer1k: readUnitPrice(item, 'cacheReadPer1k', 'cache_read_per_1k', 'cacheReadPer1m', 'cache_read_per_1m', defaultDivisor),
      cacheWritePer1k: readUnitPrice(item, 'cacheWritePer1k', 'cache_write_per_1k', 'cacheWritePer1m', 'cache_write_per_1m', defaultDivisor),
      reasoningPer1k: readUnitPrice(item, 'reasoningPer1k', 'reasoning_per_1k', 'reasoningPer1m', 'reasoning_per_1m', defaultDivisor),
      ...(profitMultiplier !== null ? { profitMultiplier } : {}),
    };
    const key = `${provider.toLowerCase()}::${model.toLowerCase()}`;
    if (!dedup.has(key)) order.push(key);
    dedup.set(key, row);
  }

  return {
    version: 1,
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
  const normalized = normalizePricingConfig(parsed);
  if (!isPricingPopulated(normalized)) {
    throw new Error('计费 JSON 中未解析到有效的 models 单价行');
  }
  return normalized;
}

export function resolveModelPrice(pricing, { provider = '', model = '' } = {}) {
  if (!isPricingPopulated(pricing)) return { rule: null, matchedBy: 'unmatched' };
  const models = pricing.models;
  const normProv = String(provider || '').trim().toLowerCase();
  const normModel = String(model || '').trim().toLowerCase();
  const bareModel = stripModelPrefix(normModel);

  const defaultRow =
    models.find((r) => r.provider.toLowerCase() === 'default' && r.model.toLowerCase() === 'default') || null;
  const nonDefault = models.filter(
    (r) => !(r.provider.toLowerCase() === 'default' && r.model.toLowerCase() === 'default'),
  );

  if (normModel) {
    if (normProv) {
      const exact = nonDefault.find(
        (r) => r.provider.toLowerCase() === normProv && r.model.toLowerCase() === normModel,
      );
      if (exact) return { rule: exact, matchedBy: 'exact' };

      const provBare = nonDefault.find(
        (r) =>
          r.provider.toLowerCase() === normProv &&
          stripModelPrefix(r.model.toLowerCase()) === bareModel,
      );
      if (provBare) return { rule: provBare, matchedBy: 'provider_bare' };
    }

    const sameModel = nonDefault.filter((r) => r.model.toLowerCase() === normModel);
    if (sameModel.length === 1) {
      return { rule: sameModel[0], matchedBy: 'model' };
    }
    if (sameModel.length > 1) {
      const sigs = new Set(sameModel.map(priceSignature));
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
      const sigs = new Set(sameBare.map(priceSignature));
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
  const usage = gen?.usage || {};
  const input = Math.max(0, Number(usage.input || 0));
  const output = Math.max(0, Number(usage.output || 0));
  const cacheRead = Math.max(0, Number(usage.cacheRead || 0));
  const cacheWrite = Math.max(0, Number(usage.cacheWrite || 0));
  const reasoning = Math.max(0, Number(usage.reasoning || 0));
  const lfRawCost = toNonNegNumber(gen?.langfuseCost ?? usage.langfuseCost ?? 0);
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

  if (isStrongLocalMatch || (rule && matchedBy === 'default' && lfRawCost <= 0)) {
    const inP = rule.inputPer1k;
    const outP = rule.outputPer1k;
    const crP = rule.cacheReadPer1k > 0 ? rule.cacheReadPer1k : inP;
    const cwP = rule.cacheWritePer1k > 0 ? rule.cacheWritePer1k : inP;
    const reP = rule.reasoningPer1k > 0 ? rule.reasoningPer1k : outP;

    const rawB = {
      input: (input * inP) / 1000,
      cacheRead: (cacheRead * crP) / 1000,
      cacheWrite: (cacheWrite * cwP) / 1000,
      output: (output * outP) / 1000,
      reasoning: (reasoning * reP) / 1000,
    };
    const totalRaw = rawB.input + rawB.cacheRead + rawB.cacheWrite + rawB.output + rawB.reasoning;
    const savedRaw = cacheRead > 0 && crP < inP ? (cacheRead * (inP - crP)) / 1000 : 0;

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

  if (lfRawCost > 0) {
    const isNativeCny = lfCostCurrency === 'CNY';
    const hasLocalCny = isPricingPopulated(cfg) && cfg.currency === 'CNY';
    const costCny = isNativeCny ? lfRawCost : lfRawCost * cfg.usdToCny;
    const costUsd = isNativeCny ? lfRawCost / cfg.usdToCny : lfRawCost;
    const cost = (hasLocalCny || isNativeCny) ? costCny : costUsd;
    const currency = (hasLocalCny || isNativeCny) ? 'CNY' : 'USD';
    const symbol = currency === 'CNY' ? '¥' : '$';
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
    rule: null,
  };
}

/**
 * Aggregate cost across one or more parsed conversations (including nested subagents).
 */
export function calculateConversationsCost(conversations, pricing) {
  const cfg = normalizePricingConfig(pricing);
  const list = Array.isArray(conversations) ? conversations : [conversations].filter(Boolean);

  let totalCost = 0;
  let totalCostCny = 0;
  let totalCostUsd = 0;
  let totalPointsRaw = 0;
  let savedByCache = 0;
  let savedByCacheCny = 0;
  let savedByCacheUsd = 0;
  let savedByCachePointsRaw = 0;
  let hasCost = false;
  let currency = cfg.currency;
  let symbol = cfg.symbol;
  let usedDefaultFallback = false;
  const breakdown = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
  const breakdownCny = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
  const breakdownUsd = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
  const breakdownPoints = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
  const tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, total: 0 };
  const byModelMap = new Map();
  const perStep = [];
  const unmatchedSet = new Set();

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
          totalCost += res.cost;
          totalCostCny += res.costCny;
          totalCostUsd += res.costUsd;
          totalPointsRaw += res.points;
          savedByCache += res.savedByCache;
          savedByCacheCny += res.savedByCacheCny;
          savedByCacheUsd += res.savedByCacheUsd;
          savedByCachePointsRaw += res.savedByCachePoints;
          currency = res.currency;
          symbol = res.symbol;
          addBreakdown(breakdown, res.breakdown);
          addBreakdown(breakdownCny, res.breakdownCny);
          addBreakdown(breakdownUsd, res.breakdownUsd);
          addBreakdown(breakdownPoints, res.breakdownPoints);
        }
        if (res.matchedBy === 'default') usedDefaultFallback = true;
        if (res.matchedBy === 'unmatched' && g.model) {
          unmatchedSet.add(g.provider ? `${g.provider}/${g.model}` : g.model);
        }

        const key = `${g.provider || ''}::${g.model || '(unknown)'}`;
        if (!byModelMap.has(key)) {
          byModelMap.set(key, {
            provider: g.provider || '',
            model: g.model || '(unknown)',
            label: res.rule?.label || '',
            calls: 0,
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

  const byModel = Array.from(byModelMap.values()).sort((a, b) => b.costCny - a.costCny);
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
