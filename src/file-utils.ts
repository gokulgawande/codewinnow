import { glob } from 'glob';
import * as path from 'path';
import * as fs from 'fs';
import * as crypto from 'crypto';
import _ignore, { type Ignore } from 'ignore';
import {
  FileInfo,
  HashedIgnoreRuleAudit,
  IgnoreAuditReport,
  IgnoreRuleInput,
  SecuritySummary,
  SkippedFile,
  ValidatedFile,
} from './types.js';
import { HierarchicalIgnore } from './ignore-engine.js';
import { isSensitivePath, scanAndRedactContent } from './security.js';

// NodeNext CJS/ESM interop helper for ignore
const createIgnore = (typeof _ignore === 'function' ? _ignore : (_ignore as any).default) as (options?: any) => Ignore;

export const HASHED_IGNORE_DOMAIN_PREFIX = 'codewinnow-ignore-v1:';

export interface IgnoreAuditCollector {
  ruleInputs?: IgnoreRuleInput[];
  report?: IgnoreAuditReport;
}

/**
 * Computes a domain-separated SHA-256 digest of a normalized ignore rule pattern
 * so manifests can prove rule enforcement without exposing sensitive directory literals.
 */
export function hashIgnorePattern(normalizedPattern: string): string {
  return crypto
    .createHash('sha256')
    .update(HASHED_IGNORE_DOMAIN_PREFIX + normalizedPattern)
    .digest('hex');
}

// Default patterns to always ignore across the repository
const DEFAULT_IGNORE_PATTERNS = [
  '.git/**',
  'node_modules/**',
  'dist/**',
  '**/build/**',
  '**/target/**',
  '**/.gradle/**',
  '**/.venv/**',
  '**/venv/**',
  '**/__pycache__/**',
  '**/.pytest_cache/**',
  '**/.mypy_cache/**',
  '**/.ruff_cache/**',
  '**/*.egg-info/**',
  '**/.tox/**',
  '**/.nox/**',
  '**/htmlcov/**',
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  '.gitignore',
];

// Binary file extensions to quickly filter out
const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.svg', '.webp',
  '.mp3', '.mp4', '.wav', '.avi', '.mov', '.mkv',
  '.zip', '.tar', '.gz', '.rar', '.7z',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.exe', '.dll', '.so', '.dylib', '.bin',
  '.ttf', '.woff', '.woff2', '.eot',
  '.pyc', '.pyo', '.pyd',
  '.class', '.jar', '.war',
  '.o', '.obj', '.lib', '.a',
  '.db', '.sqlite', '.sqlite3',
  '.DS_Store', '.Thumbs.db',
]);

/**
 * Check if a file is likely binary based on extension
 */
function isBinaryFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return BINARY_EXTENSIONS.has(ext);
}

/**
 * Check if a buffer contains binary data (inspects for null bytes in initial chunk)
 */
function isBinaryContent(buffer: Buffer): boolean {
  const checkLength = Math.min(buffer.length, 8000);
  for (let i = 0; i < checkLength; i++) {
    if (buffer[i] === 0) {
      return true;
    }
  }
  return false;
}

/**
 * Check if a resolved path is within the root directory
 * Prevents symlink traversal attacks outside the repository
 */
function isWithinRoot(resolvedPath: string, realRootDir: string): boolean {
  const normalizedResolved = path.resolve(resolvedPath);
  const normalizedRoot = path.resolve(realRootDir);
  if (normalizedResolved === normalizedRoot) {
    return true;
  }
  const prefix = normalizedRoot.endsWith(path.sep) ? normalizedRoot : normalizedRoot + path.sep;
  return normalizedResolved.startsWith(prefix);
}

/**
 * Custom error thrown when aggregate input size exceeds maximum allowed total size
 */
export class AggregateSizeExceededError extends Error {
  public readonly currentBytes: number;
  public readonly maxBytes: number;

  constructor(currentBytes: number, maxBytes: number) {
    const currentMb = (currentBytes / (1024 * 1024)).toFixed(2);
    const maxMb = (maxBytes / (1024 * 1024)).toFixed(0);
    super(`Aggregate file size (${currentMb} MB) exceeds maximum allowed total size (${maxMb} MB). Use --max-total-size <mb> to increase the limit.`);
    this.name = 'AggregateSizeExceededError';
    this.currentBytes = currentBytes;
    this.maxBytes = maxBytes;
  }
}

/**
 * Get all files in a directory, respecting hierarchical ignore patterns and security boundaries.
 * Reads content once into memory to prevent double-reads and TOCTOU races.
 */
export async function getFiles(
  rootDir: string,
  customIgnorePatterns: string[] = [],
  respectGitignore: boolean = true,
  maxFileSize: number = 10 * 1024 * 1024, // 10MB default
  skippedFiles: SkippedFile[] = [],
  outputFilePath?: string,
  manifestFilePath?: string,
  maxTotalSize: number = 50 * 1024 * 1024, // 50MB default aggregate size
  securitySummary?: SecuritySummary,
  ignoreAuditCollector?: IgnoreAuditCollector
): Promise<ValidatedFile[]> {
  const absoluteRoot = path.resolve(rootDir);
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(absoluteRoot);
  } catch {
    realRoot = absoluteRoot;
  }

  // Resolve output file real path for exclusion
  let realOutputPath: string | null = null;
  if (outputFilePath) {
    const absoluteOutputPath = path.resolve(outputFilePath);
    try {
      realOutputPath = fs.existsSync(absoluteOutputPath)
        ? fs.realpathSync(absoluteOutputPath)
        : absoluteOutputPath;
    } catch {
      realOutputPath = absoluteOutputPath;
    }
  }

  // Resolve manifest file real path for exclusion
  let realManifestPath: string | null = null;
  if (manifestFilePath) {
    const absoluteManifestPath = path.resolve(manifestFilePath);
    try {
      realManifestPath = fs.existsSync(absoluteManifestPath)
        ? fs.realpathSync(absoluteManifestPath)
        : absoluteManifestPath;
    } catch {
      realManifestPath = absoluteManifestPath;
    }
  }

  const normalizeIgnorePattern = (pattern: string): string =>
    pattern.trim().replace(/\\/g, '/').replace(/^(!?)\.\//, '$1');

  // Ensure customIgnorePatterns and ignoreAuditCollector.ruleInputs cannot silently diverge
  if (ignoreAuditCollector?.ruleInputs !== undefined && customIgnorePatterns.length > 0) {
    const normArg = customIgnorePatterns
      .map(normalizeIgnorePattern)
      .filter(p => p.length > 0 && !p.startsWith('#'));
    const normCollector = ignoreAuditCollector.ruleInputs
      .map(entry => normalizeIgnorePattern(entry.pattern))
      .filter(p => p.length > 0 && !p.startsWith('#'));
    const sameLength = normArg.length === normCollector.length;
    const sameOrder = sameLength && normArg.every((p, idx) => p === normCollector[idx]);
    if (!sameOrder) {
      throw new Error(
        `Inconsistent ignore configuration: customIgnorePatterns (${normArg.length} effective rule(s)) and ignoreAuditCollector.ruleInputs (${normCollector.length} effective rule(s)) do not match after normalization.`
      );
    }
  }

  const effectiveCustomPatterns = customIgnorePatterns.length > 0
    ? customIgnorePatterns
    : (ignoreAuditCollector?.ruleInputs?.map(r => r.pattern) ?? []);

  // Initialize directory-aware hierarchical ignore engine using realRoot so
  // symlinked repository root directories resolve consistently with glob.
  const ignoreEngine = new HierarchicalIgnore(
    realRoot,
    DEFAULT_IGNORE_PATTERNS,
    effectiveCustomPatterns,
    respectGitignore
  );

  // Build normalized rule audit metadata without exposing literal private patterns
  const rawRuleInputs: IgnoreRuleInput[] = ignoreAuditCollector?.ruleInputs
    ? ignoreAuditCollector.ruleInputs
    : effectiveCustomPatterns.map(pattern => ({ source: 'cli' as const, pattern }));
  const normalizedRuleEntries = rawRuleInputs
    .map(entry => ({
      source: entry.source,
      normalized: normalizeIgnorePattern(entry.pattern),
    }))
    .filter(entry => entry.normalized.length > 0 && !entry.normalized.startsWith('#'));

  // Prune default and explicit positive custom ignore subtrees during glob traversal
  // when no negation (!) patterns are present in effectiveCustomPatterns.
  const normalizedCustom = effectiveCustomPatterns
    .map(normalizeIgnorePattern)
    .filter(p => p.length > 0 && !p.startsWith('#'));
  const hasNegations = normalizedCustom.some(p => p.startsWith('!'));

  // Determine whether a positive custom pattern can be reliably pruned as a directory subtree in glob
  const isTraversalPrunablePositive = (pattern: string): boolean => {
    if (pattern.startsWith('!')) return false;
    const cleaned = pattern.replace(/^\/+/, '');
    if (!cleaned) return false;
    if (cleaned.endsWith('/**')) {
      return !/[*?[\]{}]/.test(cleaned.slice(0, -3).replace(/^\*\*\//, ''));
    }
    if (cleaned.endsWith('/')) {
      return !/[*?[\]{}]/.test(cleaned.slice(0, -1));
    }
    return !/[*?[\]{}]/.test(cleaned);
  };

  let cfgCounter = 0;
  let cliCounter = 0;
  const auditedRules: HashedIgnoreRuleAudit[] = normalizedRuleEntries.map(entry => {
    const ruleId = entry.source === 'config'
      ? `cfg-${String(++cfgCounter).padStart(3, '0')}`
      : `cli-${String(++cliCounter).padStart(3, '0')}`;
    return {
      ruleId,
      source: entry.source,
      patternSha256: hashIgnorePattern(entry.normalized),
      isNegation: entry.normalized.startsWith('!'),
      prunedAtTraversal: !hasNegations && isTraversalPrunablePositive(entry.normalized),
      postTraversalMatchedCount: 0,
    };
  });

  // Cumulative ignore matchers attribute post-traversal global matches/negations to the deciding rule.
  // Align with HierarchicalIgnore by keeping .git/** and node_modules/** immutable.
  const immutablePatterns = ['.git/**', 'node_modules/**'];
  const defaultIgnoreMatcher = createIgnore();
  defaultIgnoreMatcher.add([...DEFAULT_IGNORE_PATTERNS, ...immutablePatterns]);
  const cumulativeRuleMatchers: Ignore[] = [];
  for (let idx = 0; idx < normalizedRuleEntries.length; idx++) {
    const ig = createIgnore();
    ig.add(DEFAULT_IGNORE_PATTERNS);
    ig.add(normalizedRuleEntries.slice(0, idx + 1).map(e => e.normalized));
    ig.add(immutablePatterns);
    cumulativeRuleMatchers.push(ig);
  }
  let postTraversalExcludedCount = 0;
  let repositoryIgnoreExcludedCount = 0;

  const expandedPositiveCustom = hasNegations
    ? []
    : normalizedCustom.flatMap(pattern => {
        const isRootAnchored = pattern.startsWith('/');
        const cleaned = pattern.replace(/^\/+/, '');
        if (!cleaned) return [];
        if (cleaned.endsWith('/')) {
          const dir = cleaned.replace(/\/+$/, '');
          if (!dir) return [];
          const hasInnerSlash = dir.includes('/');
          if (!isRootAnchored && !hasInnerSlash && !/[*?[\]{}]/.test(dir)) {
            return [dir, `${dir}/**`, `**/${dir}`, `**/${dir}/**`];
          }
          return [dir, `${dir}/**`];
        }
        if (!/[*?[\]{}]/.test(cleaned)) {
          const hasInnerSlash = cleaned.includes('/');
          if (!isRootAnchored && !hasInnerSlash) {
            return [cleaned, `${cleaned}/**`, `**/${cleaned}`, `**/${cleaned}/**`];
          }
          return [cleaned, `${cleaned}/**`];
        }
        return [cleaned];
      });
  const globIgnorePatterns = hasNegations
    ? immutablePatterns
    : [...DEFAULT_IGNORE_PATTERNS, ...expandedPositiveCustom];

  // Find candidate files using glob rooted at realRoot (keeps follow: false for internal symlinks)
  const files = await glob('**/*', {
    cwd: realRoot,
    nodir: true,
    dot: true,
    absolute: false,
    follow: false,
    ignore: globIgnorePatterns,
  });

  const validatedFiles: ValidatedFile[] = [];
  const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
  let cumulativeBytes = 0;

  for (const file of files) {
    const normalizedPath = file.replace(/\\/g, '/');

    // Determine which custom rule (if any) last flipped global ignore state for this path
    let prevIgnored = defaultIgnoreMatcher.ignores(normalizedPath);
    let lastFlipRuleIdx = -1;
    for (let idx = 0; idx < cumulativeRuleMatchers.length; idx++) {
      const currIgnored = cumulativeRuleMatchers[idx].ignores(normalizedPath);
      if (currIgnored !== prevIgnored) {
        lastFlipRuleIdx = idx;
      }
      prevIgnored = currIgnored;
    }

    // 1. Explicit User Privacy & Default Global Exclusions
    // Evaluated BEFORE mandatory sensitive-file logging so private paths inside
    // user-excluded directories do not leak into CLI output or manifest exclusions.
    if (ignoreEngine.isGloballyIgnored(normalizedPath)) {
      if (lastFlipRuleIdx >= 0 && !auditedRules[lastFlipRuleIdx].isNegation) {
        auditedRules[lastFlipRuleIdx].postTraversalMatchedCount++;
        auditedRules[lastFlipRuleIdx].prunedAtTraversal = false;
        postTraversalExcludedCount++;
      }
      continue;
    }

    if (lastFlipRuleIdx >= 0 && auditedRules[lastFlipRuleIdx].isNegation) {
      auditedRules[lastFlipRuleIdx].postTraversalMatchedCount++;
    }

    // 2. Mandatory Sensitive File Check (Cannot be bypassed with --no-gitignore or .gitignore)
    if (isSensitivePath(normalizedPath)) {
      skippedFiles.push({ path: normalizedPath, reason: 'sensitive-file' });
      continue;
    }

    // 3. Repository .gitignore Hierarchy Check
    if (ignoreEngine.isIgnored(normalizedPath)) {
      repositoryIgnoreExcludedCount++;
      continue;
    }

    // 4. Quick extension-based binary skip
    if (isBinaryFile(file)) {
      continue;
    }

    const fullPath = path.join(realRoot, file);

    // 4. Resolve realpath for symlink traversal & output/manifest exclusion
    let realPath: string;
    try {
      realPath = fs.realpathSync(fullPath);
      
      // Exclude destination output file
      if (realOutputPath && (fullPath === realOutputPath || realPath === realOutputPath)) {
        skippedFiles.push({ path: normalizedPath, reason: 'output-file-excluded' });
        continue;
      }

      // Exclude destination manifest file
      if (realManifestPath && (fullPath === realManifestPath || realPath === realManifestPath)) {
        skippedFiles.push({ path: normalizedPath, reason: 'manifest-file-excluded' });
        continue;
      }

      // Symlink escape check
      if (!isWithinRoot(realPath, realRoot)) {
        skippedFiles.push({ path: normalizedPath, reason: 'symlink-outside-root' });
        continue;
      }

      // Mandatory sensitive-path check on the resolved realpath target
      const realRelativePath = path.relative(realRoot, realPath).replace(/\\/g, '/');
      if (isSensitivePath(realRelativePath)) {
        skippedFiles.push({ path: normalizedPath, reason: 'sensitive-file' });
        continue;
      }

      // 5. Per-file size limit check
      const stats = fs.statSync(realPath);
      if (stats.size > maxFileSize) {
        skippedFiles.push({ path: normalizedPath, reason: 'file-too-large' });
        continue;
      }

      // 6. Aggregate input size limit check
      if (cumulativeBytes + stats.size > maxTotalSize) {
        throw new AggregateSizeExceededError(cumulativeBytes + stats.size, maxTotalSize);
      }

      // 7. Single atomic read into Buffer
      const buffer = fs.readFileSync(realPath);

      // Check binary null-bytes
      if (isBinaryContent(buffer)) {
        skippedFiles.push({ path: normalizedPath, reason: 'binary-content' });
        continue;
      }

      // 8. Strict UTF-8 validation
      let rawText: string;
      try {
        rawText = utf8Decoder.decode(buffer);
      } catch {
        skippedFiles.push({ path: normalizedPath, reason: 'utf8-decode-error' });
        continue;
      }

      // 9. Content-level secret detection & safe in-memory redaction
      const redactionResult = scanAndRedactContent(rawText);
      if (redactionResult.redacted && securitySummary) {
        securitySummary.totalRedactions += redactionResult.totalRedactions;
        securitySummary.redactedFiles.push(normalizedPath);
        for (const [ruleId, count] of Object.entries(redactionResult.redactionsByRule)) {
          securitySummary.redactionsByRule[ruleId] = (securitySummary.redactionsByRule[ruleId] || 0) + count;
        }
      }

      cumulativeBytes += stats.size;
      validatedFiles.push({
        relativePath: normalizedPath,
        content: redactionResult.content,
        bytes: Buffer.byteLength(redactionResult.content, 'utf-8'),
        redacted: redactionResult.redacted,
        redactionsByRule: redactionResult.redactionsByRule,
      });
    } catch (error) {
      if (error instanceof AggregateSizeExceededError) {
        throw error;
      }
      if (error instanceof Error) {
        if ('code' in error && (error.code === 'EACCES' || error.code === 'EPERM')) {
          skippedFiles.push({ path: normalizedPath, reason: 'permission-denied' });
        } else {
          skippedFiles.push({ path: normalizedPath, reason: 'not-found' });
        }
      }
      continue;
    }
  }

  if (ignoreAuditCollector) {
    ignoreAuditCollector.report = {
      userIgnoreRules: {
        activeRuleCount: auditedRules.length,
        postTraversalExcludedCount,
        rules: auditedRules,
      },
      repositoryIgnore: {
        respectGitignore,
        excludedCount: repositoryIgnoreExcludedCount,
      },
    };
  }

  return validatedFiles.sort((a, b) => {
    if (a.relativePath < b.relativePath) return -1;
    if (a.relativePath > b.relativePath) return 1;
    return 0;
  });
}

/**
 * Converts validated files or string paths to FileInfo array.
 *
 * For string paths, enforces the same mandatory protections as `getFiles`:
 * - Rejects sensitive paths on both the input path and its realpath-resolved target (`sensitive-file`).
 * - Rejects symlinks resolving outside `rootDir` (`symlink-outside-root`).
 * - Enforces `maxFileSize` (defaults to 10 MB, matching `getFiles`), skipping oversized files (`file-too-large`).
 */
export async function readFiles(
  rootDir: string,
  files: (ValidatedFile | string)[],
  skippedFiles: SkippedFile[] = [],
  maxFileSize: number = 10 * 1024 * 1024
): Promise<FileInfo[]> {
  const results: FileInfo[] = [];
  const absoluteRoot = path.resolve(rootDir);
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(absoluteRoot);
  } catch {
    realRoot = absoluteRoot;
  }

  const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

  for (const item of files) {
    if (typeof item === 'object' && item !== null && 'content' in item) {
      // Content already validated and loaded in memory with 0 duplicate disk I/O
      const sha256 = crypto.createHash('sha256').update(item.content).digest('hex');
      results.push({
        path: item.relativePath,
        content: item.content,
        bytes: item.bytes,
        tokens: 0,
        sha256,
        redacted: item.redacted,
      });
    } else if (typeof item === 'string') {
      const normalizedItem = item.replace(/\\/g, '/');
      if (isSensitivePath(normalizedItem)) {
        skippedFiles.push({ path: normalizedItem, reason: 'sensitive-file' });
        continue;
      }

      const fullPath = path.join(realRoot, item);
      try {
        const realPath = fs.realpathSync(fullPath);
        if (!isWithinRoot(realPath, realRoot)) {
          skippedFiles.push({ path: normalizedItem, reason: 'symlink-outside-root' });
          continue;
        }

        const realRelativePath = path.relative(realRoot, realPath).replace(/\\/g, '/');
        if (isSensitivePath(realRelativePath)) {
          skippedFiles.push({ path: normalizedItem, reason: 'sensitive-file' });
          continue;
        }

        const stats = fs.statSync(realPath);
        if (stats.size > maxFileSize) {
          skippedFiles.push({ path: normalizedItem, reason: 'file-too-large' });
          continue;
        }

        const buffer = fs.readFileSync(realPath);
        if (isBinaryContent(buffer)) {
          skippedFiles.push({ path: normalizedItem, reason: 'binary-content' });
          continue;
        }

        let content: string;
        try {
          content = utf8Decoder.decode(buffer);
        } catch {
          skippedFiles.push({ path: normalizedItem, reason: 'utf8-decode-error' });
          continue;
        }

        const redaction = scanAndRedactContent(content);
        const sha256 = crypto.createHash('sha256').update(redaction.content).digest('hex');

        results.push({
          path: normalizedItem,
          content: redaction.content,
          bytes: Buffer.byteLength(redaction.content, 'utf-8'),
          tokens: 0,
          sha256,
          redacted: redaction.redacted,
        });
      } catch (error) {
        if (error instanceof Error && ('code' in error && (error.code === 'EACCES' || error.code === 'EPERM'))) {
          skippedFiles.push({ path: normalizedItem, reason: 'permission-denied' });
        } else {
          skippedFiles.push({ path: normalizedItem, reason: 'not-found' });
        }
      }
    }
  }
  return results;
}

/**
 * Read a single file's content and create FileInfo
 */
export async function readFileInfo(
  rootDir: string,
  file: string,
  skippedFiles: SkippedFile[] = [],
  maxFileSize?: number
): Promise<FileInfo | null> {
  const infos = await readFiles(rootDir, [file], skippedFiles, maxFileSize);
  return infos.length > 0 ? infos[0] : null;
}