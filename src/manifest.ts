import * as crypto from 'crypto';
import {
  DryRunResult,
  IgnoreAuditReport,
  ManifestExclusionBreakdown,
  ManifestSelectionMetadata,
  ProcessResult,
  SkippedFile,
} from './types.js';
import { TOKENIZER_ENCODING, getEffectiveInputCostPerMillion, getModelPricing } from './tokenizer.js';
import { generateOutput } from './processor.js';

export const MANIFEST_SCHEMA_VERSION = '1.2.0';
export const TOOL_VERSION = '0.2.0';

export interface ManifestSchema {
  $schema: string;
  schemaVersion: string;
  tool: {
    name: string;
    version: string;
  };
  generation: {
    format: string;
    targetDirectory: string;
    generatedAt: string;
  };
  tokenAccounting: {
    tokenizer: string;
    isProxy: boolean;
    totalTokens: number;
    contentTokensSum: number;
    framingOverheadTokens: number;
    label: string;
  };
  pricing: {
    available: boolean;
    modelId: string | null;
    modelName: string | null;
    inputCostPerMillion: number | null;
    estimatedCost: number | null;
    currency: string;
    pricingVerifiedDate: string | null;
    pricingSource: string | null;
    disclaimer: string;
  };
  budget: {
    maxFileSizeMb: number;
    maxTotalSizeMb: number;
    maxOutputTokens: number | null;
    budgetSatisfied: boolean;
  };
  metrics: {
    candidateFilesScanned: number;
    includedFilesCount: number;
    excludedFilesCount: number;
    aggregateInputBytes: number;
    outputBytes: number;
    outputTokens: number;
  };
  security: {
    redactionCount: number;
    redactionsByRule: Record<string, number>;
    redactedFiles: string[];
    statement: string;
  };
  files: Array<{
    path: string;
    bytes: number;
    tokens: number;
    sha256: string;
  }>;
  exclusions: {
    countsByReason: Record<string, number>;
    items: Array<{
      path: string;
      reason: string;
    }>;
  };
  exclusionBreakdown: ManifestExclusionBreakdown;
  artifact: {
    sha256: string;
  };
  selection?: ManifestSelectionMetadata;
}

export interface BuildManifestOptions {
  result: ProcessResult | DryRunResult;
  targetDir: string;
  skippedFiles: SkippedFile[];
  maxFileSizeMb: number;
  maxTotalSizeMb: number;
  rawOutput?: string;
  /** Number of validated candidate files before optional task-aware selection */
  candidateFilesCount?: number;
  /** Optional privacy-preserving audit metadata for ignore rules and .gitignore counts */
  ignoreAudit?: IgnoreAuditReport;
}

/**
 * Builds a deterministic, structured JSON manifest for the exported context package.
 * Never includes file contents, secrets, or matched secret values.
 */
export function buildManifest(options: BuildManifestOptions): ManifestSchema {
  const { result, targetDir, skippedFiles, maxFileSizeMb, maxTotalSizeMb, rawOutput } = options;
  const pricing = getModelPricing(result.modelId);

  // Group exclusions by reason deterministically
  const countsByReason: Record<string, number> = {};
  for (const item of skippedFiles) {
    countsByReason[item.reason] = (countsByReason[item.reason] || 0) + 1;
  }

  // Sort files deterministically by relative path
  const sortedFiles = [...result.files].sort((a, b) => a.path.localeCompare(b.path));
  const fileEntries = sortedFiles.map(f => ({
    path: f.path,
    bytes: f.bytes,
    tokens: f.tokens,
    sha256: f.sha256,
  }));

  // Sort exclusion items deterministically
  const sortedExclusions = [...skippedFiles]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map(e => ({
      path: e.path,
      reason: e.reason,
    }));

  // Partition scanner exclusions vs mandatory sensitive-file exclusions
  const mandatorySensitiveItems: Array<{ path: string; reason: 'sensitive-file' }> = [];
  const scannerItems: Array<{ path: string; reason: string }> = [];
  const scannerCountsByReason: Record<string, number> = {};
  for (const item of sortedExclusions) {
    if (item.reason === 'sensitive-file') {
      mandatorySensitiveItems.push({ path: item.path, reason: 'sensitive-file' });
    } else {
      scannerItems.push(item);
      scannerCountsByReason[item.reason] = (scannerCountsByReason[item.reason] || 0) + 1;
    }
  }

  const ignoreAudit: IgnoreAuditReport = options.ignoreAudit ?? {
    userIgnoreRules: {
      activeRuleCount: 0,
      postTraversalExcludedCount: 0,
      rules: [],
    },
    repositoryIgnore: {
      respectGitignore: true,
      excludedCount: 0,
    },
  };

  const exclusionBreakdown: ManifestExclusionBreakdown = {
    scanner: {
      count: scannerItems.length,
      countsByReason: scannerCountsByReason,
      items: scannerItems,
    },
    mandatorySensitive: {
      count: mandatorySensitiveItems.length,
      items: mandatorySensitiveItems,
    },
    userIgnoreRules: ignoreAudit.userIgnoreRules,
    repositoryIgnore: ignoreAudit.repositoryIgnore,
  };

  const contentTokensSum = result.contentTokensSum
    ?? fileEntries.reduce((acc, f) => acc + f.tokens, 0);
  const framingOverheadTokens = result.framingOverheadTokens
    ?? (result.totalTokens - contentTokensSum);

  // Artifact hash
  let artifactOutput = '';
  if (rawOutput !== undefined) {
    artifactOutput = rawOutput;
  } else if ('output' in result) {
    artifactOutput = result.output;
  } else if (result.files) {
    artifactOutput = generateOutput(result.files, result.format);
  }
  const artifactSha256 = crypto.createHash('sha256').update(artifactOutput).digest('hex');

  // Token label
  const tokenLabel = pricing && pricing.isProxy
    ? `${result.totalTokens.toLocaleString()} tokens under ${TOKENIZER_ENCODING} (proxy estimate for ${pricing.name})`
    : `${result.totalTokens.toLocaleString()} tokens under ${TOKENIZER_ENCODING}`;

  // Number of validated candidate files entering the pipeline before optional task-aware selection.
  // Scanner-stage exclusions are tracked separately in `excludedFilesCount` / `exclusions.items`.
  const candidateFilesScanned = result.selection
    ? result.selection.candidateCount
    : (options.candidateFilesCount ?? fileEntries.length);

  return {
    $schema: 'https://raw.githubusercontent.com/gokulgawande/codewinnow/main/schemas/manifest-v1.json',
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    tool: {
      name: 'codewinnow',
      version: TOOL_VERSION,
    },
    generation: {
      format: result.format,
      targetDirectory: targetDir,
      generatedAt: new Date().toISOString(),
    },
    tokenAccounting: {
      tokenizer: TOKENIZER_ENCODING,
      isProxy: result.isProxy,
      totalTokens: result.totalTokens,
      contentTokensSum,
      framingOverheadTokens,
      label: tokenLabel,
    },
    pricing: {
      available: result.pricingAvailable && pricing !== null,
      modelId: pricing ? pricing.id : null,
      modelName: pricing ? pricing.name : null,
      inputCostPerMillion: pricing ? getEffectiveInputCostPerMillion(result.totalTokens, result.modelId) : null,
      estimatedCost: result.estimatedCost,
      currency: 'USD',
      pricingVerifiedDate: pricing ? pricing.pricingVerifiedDate : null,
      pricingSource: pricing ? pricing.pricingSource : null,
      disclaimer: 'Approximate proxy input-only estimate under cl100k_base for the exported context packet; excludes system prompts, conversation history, other request framing, output tokens, caching, and variable discounts. Any long-context threshold is approximate and actual provider billing tiers may differ.',
    },
    budget: {
      maxFileSizeMb,
      maxTotalSizeMb,
      maxOutputTokens: result.maxOutputTokens || null,
      budgetSatisfied: result.budgetSatisfied,
    },
    metrics: {
      candidateFilesScanned,
      includedFilesCount: fileEntries.length,
      excludedFilesCount: sortedExclusions.length,
      aggregateInputBytes: result.aggregateInputBytes,
      outputBytes: result.outputBytes,
      outputTokens: result.totalTokens,
    },
    security: {
      redactionCount: result.security.totalRedactions,
      redactionsByRule: result.security.redactionsByRule,
      redactedFiles: [...result.security.redactedFiles].sort((a, b) => a.localeCompare(b)),
      statement: 'Heuristic detection protects against common accidental secret disclosures; not guaranteed to catch all custom or obfuscated secrets.',
    },
    files: fileEntries,
    exclusions: {
      countsByReason,
      items: sortedExclusions,
    },
    exclusionBreakdown,
    artifact: {
      sha256: artifactSha256,
    },
    ...(result.selection ? { selection: result.selection } : {}),
  };
}
