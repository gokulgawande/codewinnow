import { get_encoding, Tiktoken } from 'tiktoken';

let encoder: Tiktoken | null = null;

/**
 * Active tokenizer encoding identifier.
 */
export const TOKENIZER_ENCODING = 'cl100k_base';

/**
 * Default supported model preset for input cost estimation.
 */
export const DEFAULT_MODEL_ID = 'gpt-6.2-sol';

/**
 * Get the tiktoken encoder (cl100k_base encoding)
 */
function getEncoder(): Tiktoken {
  if (!encoder) {
    encoder = get_encoding(TOKENIZER_ENCODING);
  }
  return encoder;
}

/**
 * Count tokens in a string under cl100k_base encoding
 */
export function countTokens(text: string): number {
  const enc = getEncoder();
  return enc.encode(text).length;
}

/**
 * Count tokens for multiple strings
 */
export function countTokensBatch(texts: string[]): number[] {
  const enc = getEncoder();
  return texts.map(text => enc.encode(text).length);
}

export interface ModelPricing {
  id: string;
  name: string;
  provider: string;
  costPer1k: number;
  costPerMillion: number;
  longContextThreshold?: number;
  longContextCostPerMillion?: number;
  rateLabel?: string;
  pricingSource: string;
  pricingVerifiedDate: string;
  isProxy: boolean;
  notes: string;
}

export const MODEL_PRICING: Record<string, ModelPricing> = {
  'gpt-6.2-sol': {
    id: 'gpt-6.2-sol',
    name: 'GPT-6.2 Sol',
    provider: 'OpenAI',
    costPer1k: 0.002,
    costPerMillion: 2.0,
    longContextThreshold: 272000,
    longContextCostPerMillion: 4.0,
    pricingSource: 'https://openai.com/api/pricing/',
    pricingVerifiedDate: '2026-12-01',
    isProxy: true,
    notes: 'cl100k_base proxy estimate; standard input rate $2.00/1M tokens (<=272K) and $4.00/1M tokens (>272K). Threshold decision is approximate using exported context cl100k_base proxy tokens; excludes system prompts, conversation history, and request framing, so actual provider billing tier may differ.',
  },
  'claude-sonnet-5-5': {
    id: 'claude-sonnet-5-5',
    name: 'Claude Sonnet 5.5',
    provider: 'Anthropic',
    costPer1k: 0.002,
    costPerMillion: 2.0,
    pricingSource: 'https://www.anthropic.com/pricing',
    pricingVerifiedDate: '2026-12-01',
    isProxy: true,
    notes: 'cl100k_base proxy estimate (Anthropic uses a proprietary tokenizer); flat standard input rate $2.00/1M tokens across the 1M context window. Input-only estimate; excludes system prompts, conversation history, prompt caching, batch discounts, and output tokens.',
  },
  'deepseek-flash': {
    id: 'deepseek-flash',
    name: 'DeepSeek V4.1 Flash',
    provider: 'DeepSeek',
    costPer1k: 0.0003,
    costPerMillion: 0.3,
    rateLabel: 'peak cache-miss',
    pricingSource: 'https://api-docs.deepseek.com/quick_start/pricing',
    pricingVerifiedDate: '2026-12-01',
    isProxy: true,
    notes: 'cl100k_base proxy estimate for deepseek-flash (DeepSeek-V4.1-Flash-1017); conservative peak cache-miss input rate $0.30/1M tokens (01:00-04:00 & 06:00-10:00 UTC Mon-Fri; off-peak cache-miss is $0.15/1M; cache-hit is $0.006/1M peak / $0.003/1M off-peak). Input-only estimate; excludes output tokens.',
  },
};

const MODEL_ALIASES: Record<string, string> = {
  'gpt-6.2-sol': 'gpt-6.2-sol',
  'gpt6.2-sol': 'gpt-6.2-sol',
  'gpt-6.2': 'gpt-6.2-sol',
  'sol': 'gpt-6.2-sol',
  'openai': 'gpt-6.2-sol',
  'claude-sonnet-5-5': 'claude-sonnet-5-5',
  'claude-sonnet-5.5': 'claude-sonnet-5-5',
  'claude 5.5 sonnet': 'claude-sonnet-5-5',
  'claude-sonnet': 'claude-sonnet-5-5',
  'claude': 'claude-sonnet-5-5',
  'sonnet': 'claude-sonnet-5-5',
  'deepseek-flash': 'deepseek-flash',
  'deepseek-v4.1-flash': 'deepseek-flash',
  'deepseek-v4-1-flash': 'deepseek-flash',
  'deepseek-v4.1-flash-1017': 'deepseek-flash',
  'deepseek': 'deepseek-flash',
};

/**
 * Returns list of canonical supported model names.
 */
export function getSupportedModelIds(): string[] {
  return Object.keys(MODEL_PRICING);
}

/**
 * Check if a model name or alias is supported.
 */
export function isModelSupported(modelName: string): boolean {
  if (!modelName) return false;
  const normalized = modelName.toLowerCase().trim();
  const canonical = MODEL_ALIASES[normalized] || normalized;
  return Boolean(MODEL_PRICING[canonical]);
}

/**
 * Resolve model identifier to supported ModelPricing.
 * Returns null if the model is unknown (never silently falls back to another model).
 */
export function getModelPricing(modelName: string = DEFAULT_MODEL_ID): ModelPricing | null {
  if (!modelName) return null;
  const normalized = modelName.toLowerCase().trim();
  const canonicalId = MODEL_ALIASES[normalized] || normalized;
  return MODEL_PRICING[canonicalId] || null;
}

/**
 * Validates a model name and returns canonical ID.
 * Throws an explicit error if the model is not supported.
 */
export function validateModelName(modelName: string): string {
  const normalized = modelName.toLowerCase().trim();
  const canonicalId = MODEL_ALIASES[normalized] || normalized;
  if (!MODEL_PRICING[canonicalId]) {
    const supported = getSupportedModelIds().join(', ');
    throw new Error(`Unknown model "${modelName}". Supported models: ${supported}`);
  }
  return canonicalId;
}

/**
 * Resolve the effective input cost per 1M tokens, accounting for long-context
 * pricing thresholds where applicable.
 */
export function getEffectiveInputCostPerMillion(
  tokens: number,
  model: string = DEFAULT_MODEL_ID
): number | null {
  const pricing = getModelPricing(model);
  if (!pricing) {
    return null;
  }
  if (
    pricing.longContextThreshold !== undefined &&
    pricing.longContextCostPerMillion !== undefined &&
    tokens > pricing.longContextThreshold
  ) {
    return pricing.longContextCostPerMillion;
  }
  return pricing.costPerMillion;
}

/**
 * Estimate cost based on token count for a specified model.
 * Returns null if the model is unknown or pricing is unavailable.
 *
 * Note: This estimate covers context input tokens only. Actual costs
 * will vary with system prompts, chat history, output generation,
 * prompt caching discounts, time-of-day windows, and live API pricing adjustments.
 */
export function estimateCost(tokens: number, model: string = DEFAULT_MODEL_ID): number | null {
  const effectiveRatePerMillion = getEffectiveInputCostPerMillion(tokens, model);
  if (effectiveRatePerMillion === null) {
    return null;
  }
  return (tokens / 1_000_000) * effectiveRatePerMillion;
}

/**
 * Human-readable token accounting label.
 */
export function getTokenAccountingLabel(modelId: string, tokens: number): string {
  const pricing = getModelPricing(modelId);
  if (!pricing) {
    return `${tokens.toLocaleString()} tokens under ${TOKENIZER_ENCODING}`;
  }
  if (pricing.isProxy) {
    return `${tokens.toLocaleString()} tokens under ${TOKENIZER_ENCODING} (proxy estimate for ${pricing.name})`;
  }
  return `${tokens.toLocaleString()} tokens under ${TOKENIZER_ENCODING} (exact for ${pricing.name})`;
}

/**
 * Free the encoder resources
 */
export function freeEncoder(): void {
  if (encoder) {
    encoder.free();
    encoder = null;
  }
}