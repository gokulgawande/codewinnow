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

export interface FileSelectionDecision {
  path: string;
  score: number;
  reasons: SelectionReasonCode[];
  matchedTerms?: string[];
  supportingPaths?: string[];
}

export interface ManifestSelectionMetadata {
  selectionMode: 'task-aware';
  algorithmVersion: string;
  taskQueryHash: string;
  candidateCount: number;
  selectedCount: number;
  decisions: FileSelectionDecision[];
  tokenBudget?: {
    maxOutputTokens: number | null;
    selectedTokens: number;
    budgetSatisfied: boolean;
  };
}

export interface DryRunResult {
  files: FileInfo[];
  totalTokens: number;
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