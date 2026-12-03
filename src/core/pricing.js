/**
 * Dedicated model pricing configuration & real-time cost calculator.
 * Works on both historical and live Langfuse traces without touching Langfuse server settings.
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
  return `${r.inputPer1k}|${r.outputPer1k}|${r.cacheReadPer1k}|${r.cacheWritePer1k}|${r.reasoningPer1k}`;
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
  const usdToCny = Number(obj.usdToCny ?? obj.usd_to_cny ?? base.usdToCny);
  const updatedAt = obj.updatedAt ? String(obj.updatedAt) : '';

  const rawModels = Array.isArray(obj.models) ? obj.models : [];
  const dedup = new Map();
  const order = [];

  for (const item of rawModels) {
    if (!item || typeof item !== 'object') continue;
    if (item.enabled === 0 || item.enabled === false) continue;
    const model = String(item.model || item.modelName || '').trim();
    if (!model) continue;
    const provider = String(item.provider || '').trim();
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
    };
    const key = `${provider.toLowerCase()}::${model.toLowerCase()}`;
    if (!dedup.has(key)) order.push(key);
    dedup.set(key, row);
  }

  return {
    version: 1,
    currency,
    symbol,
    usdToCny: Number.isFinite(usdToCny) && usdToCny > 0 ? usdToCny : DEFAULT_PRICING.usdToCny,
    unit: 'per_1k',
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

/**
 * Resolve the best pricing rule for a (provider, model) pair.
 * Order:
 *   1. Exact (provider, model)
 *   2. Exact provider + vendor-stripped model (e.g. kimi + kimi/kimi-k2.6 -> kimi/kimi-k2.6 or kimi-k2.6)
 *   3. Exact model across providers (if unambiguous OR provider is generic wire protocol like openai/anthropic)
 *   4. Vendor-stripped bare model (if unambiguous)
 *   5. Regex matchPattern rule
 *   6. ("default", "default") fallback row
 */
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
    // 1. Exact (provider, model)
    if (normProv) {
      const exact = nonDefault.find(
        (r) => r.provider.toLowerCase() === normProv && r.model.toLowerCase() === normModel,
      );
      if (exact) return { rule: exact, matchedBy: 'exact' };

      // 2. Exact provider + bare model
      const provBare = nonDefault.find(
        (r) =>
          r.provider.toLowerCase() === normProv &&
          stripModelPrefix(r.model.toLowerCase()) === bareModel,
      );
      if (provBare) return { rule: provBare, matchedBy: 'provider_bare' };
    }

    // 3. Exact model name across providers
    const sameModel = nonDefault.filter((r) => r.model.toLowerCase() === normModel);
    if (sameModel.length === 1) {
      return { rule: sameModel[0], matchedBy: 'model' };
    }
    if (sameModel.length > 1) {
      const sigs = new Set(sameModel.map(priceSignature));
      if (sigs.size === 1) {
        return { rule: sameModel[0], matchedBy: 'model' };
      }
      // If provider was omitted or generic wire protocol, check if there is a provider-less row
      if (GENERIC_WIRE_PROVIDERS.has(normProv)) {
        const genericRow = sameModel.find((r) => !r.provider);
        if (genericRow) return { rule: genericRow, matchedBy: 'model' };
      }
    }

    // 4. Bare model name (vendor/ prefix stripped)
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

    // 5. Regex matchPattern
    for (const r of nonDefault) {
      if (!r.matchPattern) continue;
      try {
        const re = new RegExp(r.matchPattern, 'i');
        if (re.test(model) || (normProv && re.test(`${provider}/${model}`))) {
          return { rule: r, matchedBy: 'pattern' };
        }
      } catch {
        // ignore invalid user regex
      }
    }
  }

  // 6. Default fallback row
  if (defaultRow) {
    return { rule: defaultRow, matchedBy: 'default' };
  }
  return { rule: null, matchedBy: 'unmatched' };
}

/**
 * Calculate cost for a single LLM generation step.
 * Follows Langfuse v4 usageDetails semantics (input excludes cacheRead/cacheWrite; output excludes reasoning)
 * and backend billing_calc.py fallback rules (cache price <= 0 falls back to input price).
 */
export function calculateGenerationCost(gen, pricing) {
  const cfg = normalizePricingConfig(pricing);
  const usage = gen?.usage || {};
  const input = Math.max(0, Number(usage.input || 0));
  const output = Math.max(0, Number(usage.output || 0));
  const cacheRead = Math.max(0, Number(usage.cacheRead || 0));
  const cacheWrite = Math.max(0, Number(usage.cacheWrite || 0));
  const reasoning = Math.max(0, Number(usage.reasoning || 0));
  const lfUsdCost = toNonNegNumber(gen?.langfuseCost ?? usage.langfuseCost ?? 0);

  const { rule, matchedBy } = resolveModelPrice(cfg, {
    provider: gen?.provider || '',
    model: gen?.model || '',
  });

  const isStrongLocalMatch =
    Boolean(rule) && matchedBy !== 'default' && matchedBy !== 'unmatched';

  // Prefer strong local pricing match; else if Langfuse returned native cost > 0, use it; else default fallback
  if (isStrongLocalMatch || (rule && matchedBy === 'default' && lfUsdCost <= 0)) {
    const inP = rule.inputPer1k;
    const outP = rule.outputPer1k;
    const crP = rule.cacheReadPer1k > 0 ? rule.cacheReadPer1k : inP;
    const cwP = rule.cacheWritePer1k > 0 ? rule.cacheWritePer1k : inP;
    const reP = rule.reasoningPer1k > 0 ? rule.reasoningPer1k : outP;

    const inputCost = (input * inP) / 1000;
    const cacheReadCost = (cacheRead * crP) / 1000;
    const cacheWriteCost = (cacheWrite * cwP) / 1000;
    const outputCost = (output * outP) / 1000;
    const reasoningCost = (reasoning * reP) / 1000;
    const totalCost = inputCost + cacheReadCost + cacheWriteCost + outputCost + reasoningCost;
    const savedByCache = cacheRead > 0 && crP < inP ? (cacheRead * (inP - crP)) / 1000 : 0;

    return {
      hasCost: true,
      cost: totalCost,
      currency: cfg.currency,
      symbol: cfg.symbol,
      savedByCache,
      breakdown: {
        input: inputCost,
        cacheRead: cacheReadCost,
        cacheWrite: cacheWriteCost,
        output: outputCost,
        reasoning: reasoningCost,
      },
      source: 'local_pricing',
      matchedBy,
      rule,
    };
  }

  if (lfUsdCost > 0) {
    const hasLocalCny = isPricingPopulated(cfg) && cfg.currency === 'CNY';
    const cost = hasLocalCny ? lfUsdCost * cfg.usdToCny : lfUsdCost;
    const currency = hasLocalCny ? 'CNY' : 'USD';
    const symbol = hasLocalCny ? cfg.symbol : '$';
    return {
      hasCost: true,
      cost,
      currency,
      symbol,
      savedByCache: 0,
      breakdown: {
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        reasoning: 0,
      },
      source: 'langfuse',
      matchedBy: 'langfuse',
      rule: null,
    };
  }

  return {
    hasCost: false,
    cost: 0,
    currency: cfg.currency,
    symbol: cfg.symbol,
    savedByCache: 0,
    breakdown: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 },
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
  let savedByCache = 0;
  let hasCost = false;
  let currency = cfg.currency;
  let symbol = cfg.symbol;
  let usedDefaultFallback = false;
  const breakdown = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
  const tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, total: 0 };
  const byModelMap = new Map();
  const perStep = [];
  const unmatchedSet = new Set();

  function walkConversation(conv, traceLabel) {
    if (!conv || !Array.isArray(conv.steps)) return;
    for (const step of conv.steps) {
      const g = step.generation;
      if (g) {
        const res = calculateGenerationCost(g, cfg);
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
          savedByCache += res.savedByCache;
          currency = res.currency;
          symbol = res.symbol;
          breakdown.input += res.breakdown.input;
          breakdown.cacheRead += res.breakdown.cacheRead;
          breakdown.cacheWrite += res.breakdown.cacheWrite;
          breakdown.output += res.breakdown.output;
          breakdown.reasoning += res.breakdown.reasoning;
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
            savedByCache: 0,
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
        entry.savedByCache += res.savedByCache;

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

  list.forEach((conv, idx) => {
    const lbl = conv.opening?.roleLabel || `Trace ${idx + 1}`;
    walkConversation(conv, lbl);
  });

  const byModel = Array.from(byModelMap.values()).sort((a, b) => b.cost - a.cost);
  return {
    hasCost,
    totalCost,
    savedByCache,
    currency,
    symbol,
    breakdown,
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
