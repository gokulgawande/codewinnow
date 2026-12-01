import { encoding_for_model, Tiktoken } from 'tiktoken';

let encoder: Tiktoken | null = null;

/**
 * Active tokenizer encoding identifier.
 */
export const TOKENIZER_ENCODING = 'cl100k_base';

/**
 * Get the tiktoken encoder (cl100k_base encoding for GPT-4/ChatGPT)
 */
function getEncoder(): Tiktoken {
  if (!encoder) {
    encoder = encoding_for_model('gpt-4');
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
  pricingSource: string;
  pricingVerifiedDate: string;
  isProxy: boolean;
  notes: string;
}

export const MODEL_PRICING: Record<string, ModelPricing> = {
  'gpt-4': {
    id: 'gpt-4',
    name: 'GPT-4',
    provider: 'OpenAI',
    costPer1k: 0.01,
    costPerMillion: 10.0,
    pricingSource: 'https://openai.com/api/pricing/',
    pricingVerifiedDate: '2026-10-26',
    isProxy: false,
    notes: 'Native cl100k_base tokenization; input rate based on GPT-4 Turbo ($10.00 / 1M input tokens).',
  },
  'gpt-4o': {
    id: 'gpt-4o',
    name: 'GPT-4o',
    provider: 'OpenAI',
    costPer1k: 0.0025,
    costPerMillion: 2.5,
    pricingSource: 'https://openai.com/api/pricing/',
    pricingVerifiedDate: '2026-10-26',
    isProxy: true,
    notes: 'cl100k_base proxy estimate (GPT-4o natively uses o200k_base); input rate $2.50 / 1M input tokens.',
  },
  'claude-3-5-sonnet': {
    id: 'claude-3-5-sonnet',
    name: 'Claude 3.5 Sonnet',
    provider: 'Anthropic',
    costPer1k: 0.003,
    costPerMillion: 3.0,
    pricingSource: 'https://www.anthropic.com/pricing',
    pricingVerifiedDate: '2026-10-26',
    isProxy: true,
    notes: 'cl100k_base proxy estimate (Anthropic uses proprietary tokenizer); input rate $3.00 / 1M input tokens.',
  },
  'claude-3-haiku': {
    id: 'claude-3-haiku',
    name: 'Claude 3 Haiku',
    provider: 'Anthropic',
    costPer1k: 0.00025,
    costPerMillion: 0.25,
    pricingSource: 'https://www.anthropic.com/pricing',
    pricingVerifiedDate: '2026-10-26',
    isProxy: true,
    notes: 'cl100k_base proxy estimate; input rate $0.25 / 1M input tokens.',
  },
  'deepseek': {
    id: 'deepseek',
    name: 'DeepSeek-V3',
    provider: 'DeepSeek',
    costPer1k: 0.00027,
    costPerMillion: 0.27,
    pricingSource: 'https://api-docs.deepseek.com/quick_start/pricing',
    pricingVerifiedDate: '2026-10-26',
    isProxy: true,
    notes: 'cl100k_base proxy estimate; standard cache-miss input rate $0.27 / 1M input tokens.',
  },
};

const MODEL_ALIASES: Record<string, string> = {
  'gpt4': 'gpt-4',
  'gpt-4': 'gpt-4',
  'gpt4o': 'gpt-4o',
  'gpt-4o': 'gpt-4o',
  'claude': 'claude-3-5-sonnet',
  'claude-sonnet': 'claude-3-5-sonnet',
  'claude-3-5-sonnet': 'claude-3-5-sonnet',
  'claude-3.5-sonnet': 'claude-3-5-sonnet',
  'claude 3.5 sonnet': 'claude-3-5-sonnet',
  'sonnet': 'claude-3-5-sonnet',
  'claude-3-haiku': 'claude-3-haiku',
  'claude-haiku': 'claude-3-haiku',
  'claude 3 haiku': 'claude-3-haiku',
  'haiku': 'claude-3-haiku',
  'deepseek': 'deepseek',
  'deepseek-chat': 'deepseek',
  'deepseek-v3': 'deepseek',
  'deepseek-r1': 'deepseek',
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
export function getModelPricing(modelName: string = 'gpt-4'): ModelPricing | null {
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
 * Estimate cost based on token count for a specified model.
 * Returns null if the model is unknown or pricing is unavailable.
 * 
 * ⚠️ Note: This estimate covers context input tokens only. Actual costs
 * will vary with system prompts, chat history, output generation,
 * prompt caching discounts, and live API pricing adjustments.
 */
export function estimateCost(tokens: number, model: string = 'gpt-4'): number | null {
  const pricing = getModelPricing(model);
  if (!pricing) {
    return null;
  }
  return (tokens / 1000) * pricing.costPer1k;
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