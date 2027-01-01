export type OutputFormat = 'markdown' | 'xml';

export type SupportedModel = 'gpt-6.2-sol' | 'claude-sonnet-5-5' | 'deepseek-flash';

export interface CliOptions {
  path: string;
  output?: string;
  ignore?: string;
  gitignore?: boolean;
  noGitignore?: boolean;
  dryRun: boolean;
  maxFileSize?: number;
  maxTotalSize?: number;
  maxOutputTokens?: number;
  format?: OutputFormat;
  model?: string;
  copy?: boolean;
  manifest?: string;
  task?: string;
  explainSelection?: boolean;
}

export interface ConfigFileOptions {
  ignore?: string[];
  format?: OutputFormat;
  model?: string;
  maxFileSize?: number;
  maxTotalSize?: number;
  maxOutputTokens?: number;
  manifest?: string;
}

export interface FileInfo {
  path: string;
  content: string;
  tokens: number;
  bytes: number;
  sha256: string;
  redacted?: boolean;
}

// Internal type for validated file with in-memory content
export interface ValidatedFile {
  relativePath: string;
  content: string;
  bytes: number;
  redacted: boolean;
  redactionsByRule?: Record<string, number>;
}

export type SkippedFileReason =
  | 'symlink-outside-root'
  | 'permission-denied'
  | 'file-too-large'
  | 'aggregate-size-exceeded'
  | 'not-found'
  | 'utf8-decode-error'
  | 'binary-content'
  | 'sensitive-file'
  | 'output-file-excluded'
  | 'manifest-file-excluded';

export interface SkippedFile {
  path: string;
  reason: SkippedFileReason;
}

export type IgnoreRuleSource = 'config' | 'cli';

export interface IgnoreRuleInput {
  source: IgnoreRuleSource;
  pattern: string;
}

export interface HashedIgnoreRuleAudit {
  ruleId: string;
  source: IgnoreRuleSource;
  patternSha256: string;
  isNegation: boolean;
  prunedAtTraversal: boolean;
  postTraversalMatchedCount: number;
}

export interface IgnoreAuditReport {
  userIgnoreRules: {
    activeRuleCount: number;
    postTraversalExcludedCount: number;
    rules: HashedIgnoreRuleAudit[];
  };
  repositoryIgnore: {
    respectGitignore: boolean;
    excludedCount: number;
  };
}

export interface ManifestExclusionBreakdown {
  scanner: {
    count: number;
    countsByReason: Record<string, number>;
    items: Array<{
      path: string;
      reason: string;
    }>;
  };
  mandatorySensitive: {
    count: number;
    items: Array<{
      path: string;
      reason: 'sensitive-file';
    }>;
  };
  userIgnoreRules: {
    activeRuleCount: number;
    postTraversalExcludedCount: number;
    rules: HashedIgnoreRuleAudit[];
  };
  repositoryIgnore: {
    respectGitignore: boolean;
    excludedCount: number;
  };
}

export interface SecuritySummary {
  totalRedactions: number;
  redactionsByRule: Record<string, number>;
  redactedFiles: string[];
}

export type SelectionReasonCode =
  | 'path-term-match'
  | 'content-term-match'
  | 'local-import-dependency'
  | 'local-importer-dependency'
  | 'test-intent-match';

export type GraphEdgeKind =
  | 'ts-relative'
  | 'py-import'
  | 'java-import'
  | 'java-same-package'
  | 'sql-lineage'
  | 'dbt-ref';

export type RelationshipKind =
  | 'primary-implementation'
  | 'direct-dependency'
  | 'direct-caller'
  | 'direct-regression-test'
  | 'incidental-test'
  | 'incidental-lexical'
  | 'documentation'
  | 'unmatched';

export type OmissionReasonCode =
  | 'no-query-or-graph-match'
  | 'below-score-cutoff'
  | 'non-code-insufficient-lexical'
  | 'test-without-query-match'
  | 'exceeded-remaining-budget'
  | 'blocked-by-monotonic-prefix';

export interface DependencyEdgeSummary {
  peerPath: string;
  direction: 'imports' | 'imported-by';
  edgeKind: GraphEdgeKind;
  hop: 1 | 2;
}

export interface FileSelectionDecision {
  path: string;
  rank?: number;
  score: number;
  lexicalScore?: number;
  graphBoost?: number;
  relationshipKind?: RelationshipKind;
  reasons: SelectionReasonCode[];
  dependencyEdges?: DependencyEdgeSummary[];
  matchedTerms?: string[];
  supportingPaths?: string[];
  estimatedFileTokens?: number;
  utilityDensity?: number;
  availableBudgetAtEvaluation?: number | null;
  marginalPacketTokens?: number | null;
  fitted?: boolean;
}

export interface OmittedFileDecision {
  path: string;
  stage: 'eligibility' | 'packing';
  rank: number | null;
  score: number;
  lexicalScore: number;
  graphBoost: number;
  relationshipKind: RelationshipKind;
  reasons: SelectionReasonCode[];
  dependencyEdges?: DependencyEdgeSummary[];
  matchedTerms?: string[];
  supportingPaths?: string[];
  estimatedFileTokens: number;
  utilityDensity: number | null;
  availableBudgetAtEvaluation: number | null;
  marginalPacketTokens: number | null;
  fitted: boolean | null;
  omissionReason: OmissionReasonCode;
  blockedByPath?: string;
}

export interface ManifestSelectionMetadata {
  selectionMode: 'task-aware';
  algorithmVersion: string;
  taskQueryHash: string;
  candidateCount: number;
  selectedCount: number;
  omittedCount?: number;
  prefixHaltedAt?: string | null;
  decisions: FileSelectionDecision[];
  omissions?: OmittedFileDecision[];
  tokenBudget?: {
    maxOutputTokens: number | null;
    selectedTokens: number;
    budgetSatisfied: boolean;
  };
}

export interface DryRunResult {
  files: FileInfo[];
  totalTokens: number;
  contentTokensSum?: number;
  framingOverheadTokens?: number;
  estimatedCost: number | null;
  modelId: string;
  modelName: string;
  isProxy: boolean;
  pricingAvailable: boolean;
  format: OutputFormat;
  aggregateInputBytes: number;
  outputBytes: number;
  budgetSatisfied: boolean;
  maxOutputTokens?: number;
  security: SecuritySummary;
  selection?: ManifestSelectionMetadata;
}

export interface ProcessResult {
  output: string;
  markdown: string; // Alias for backward compatibility
  totalTokens: number;
  contentTokensSum?: number;
  framingOverheadTokens?: number;
  estimatedCost: number | null;
  format: OutputFormat;
  modelId: string;
  modelName: string;
  isProxy: boolean;
  pricingAvailable: boolean;
  aggregateInputBytes: number;
  outputBytes: number;
  budgetSatisfied: boolean;
  maxOutputTokens?: number;
  security: SecuritySummary;
  files: FileInfo[];
  selection?: ManifestSelectionMetadata;
}
