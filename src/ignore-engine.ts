import * as path from 'path';
import * as fs from 'fs';
import _ignore, { type Ignore } from 'ignore';

// NodeNext CJS/ESM interop helper for ignore
const createIgnore = (typeof _ignore === 'function' ? _ignore : (_ignore as any).default) as (options?: any) => Ignore;

/**
 * Hierarchical, directory-aware ignore engine for Git-like ignore semantics.
 * 
 * Supports:
 * - Root and nested .gitignore files evaluated relative to their directory.
 * - Parent directory exclusion pruning (children cannot unignore inside an excluded parent directory).
 * - Nested pattern overrides and negations (!pattern).
 * - Global custom ignore patterns and built-in default ignore patterns.
 */
export class HierarchicalIgnore {
  private globalIgnore: Ignore;
  private directorySubtreeIgnore: Ignore;
  private directoryIgnores: Map<string, Ignore> = new Map();
  private respectGitignore: boolean;
  private rootDir: string;
  private hasCustomNegations: boolean = false;

  constructor(
    rootDir: string,
    defaultPatterns: string[] = [],
    customPatterns: string[] = [],
    respectGitignore: boolean = true
  ) {
    this.rootDir = path.resolve(rootDir);
    this.respectGitignore = respectGitignore;
    
    // Global filter for default patterns and custom CLI/config patterns
    this.globalIgnore = createIgnore();
    this.directorySubtreeIgnore = createIgnore();
    if (defaultPatterns.length > 0) {
      this.globalIgnore.add(defaultPatterns);
    }
    const normalizedCustom = customPatterns
      .map(p => p.trim().replace(/\\/g, '/').replace(/^(!?)\.\//, '$1'))
      .filter(Boolean);
    this.hasCustomNegations = normalizedCustom.some(p => p.startsWith('!'));
    if (normalizedCustom.length > 0) {
      this.globalIgnore.add(normalizedCustom);
    }
    // Never allow custom negations to unignore .git or node_modules
    this.globalIgnore.add(['.git/**', 'node_modules/**']);

    if (!this.hasCustomNegations) {
      const dirSubtreePatterns: string[] = [];
      for (const raw of [...defaultPatterns, ...normalizedCustom]) {
        if (raw.startsWith('!')) continue;
        const isRootAnchored = raw.startsWith('/');
        const cleaned = raw.replace(/^\/+/, '');
        if (!cleaned) continue;
        if (cleaned.endsWith('/**')) {
          const dir = cleaned.slice(0, -3).replace(/\/+$/, '');
          if (dir) {
            const anchored = dir.startsWith('**/') ? dir : `/${dir}`;
            dirSubtreePatterns.push(anchored, `${anchored}/`);
          }
        } else if (cleaned.endsWith('/')) {
          dirSubtreePatterns.push(isRootAnchored ? `/${cleaned}` : cleaned);
        } else if (!/[*?[\]{}]/.test(cleaned)) {
          const target = isRootAnchored ? `/${cleaned}` : cleaned;
          dirSubtreePatterns.push(target, `${target}/`);
        }
      }
      if (dirSubtreePatterns.length > 0) {
        this.directorySubtreeIgnore.add(dirSubtreePatterns);
      }
    }

    if (this.respectGitignore) {
      this.loadGitignoreFiles(this.rootDir);
    }
  }

  /**
   * Recursively discovers and loads all .gitignore files in the project tree.
   * Skips .git and node_modules directories to prevent traversing ignored trees.
   */
  private loadGitignoreFiles(dir: string): void {
    const gitignorePath = path.join(dir, '.gitignore');
    if (fs.existsSync(gitignorePath)) {
      try {
        const content = fs.readFileSync(gitignorePath, 'utf-8');
        const relDir = path.relative(this.rootDir, dir).replace(/\\/g, '/');
        const ig = createIgnore();
        ig.add(content);
        this.directoryIgnores.set(relDir === '' ? '.' : relDir, ig);
      } catch {
        // Can't read .gitignore, skip
      }
    }

    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          // Never recurse into .git, node_modules, or globally ignored directories
          if (entry.name !== '.git' && entry.name !== 'node_modules') {
            const subDirPath = path.join(dir, entry.name);
            const relSubDir = path.relative(this.rootDir, subDirPath).replace(/\\/g, '/');
            if (!this.isDirectoryGloballyIgnored(relSubDir)) {
              this.loadGitignoreFiles(subDirPath);
            }
          }
        }
      }
    } catch {
      // Directory read error, skip
    }
  }

  /**
   * Check if a relative path matches built-in default or explicit user global ignore patterns
   * (independent of .gitignore rules).
   */
  public isGloballyIgnored(relativePath: string): boolean {
    const normalized = relativePath.replace(/\\/g, '/').replace(/^\.\//, '');
    return this.globalIgnore.ignores(normalized);
  }

  /**
   * Check if a directory subtree is excluded by explicit directory/subtree global ignore patterns
   * (such as `dir`, `dir/`, or `dir/**`). Wildcard file patterns like `__*` or `*probe*` do not
   * trigger directory pruning. Disabled for non-`.git`/`node_modules` directories when custom
   * negation (`!`) patterns are present so re-included subtrees and nested `.gitignore` files are
   * not skipped prematurely.
   */
  public isDirectoryGloballyIgnored(relDir: string): boolean {
    const normalized = relDir.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!normalized || normalized === '.') {
      return false;
    }
    if (
      normalized === '.git' ||
      normalized.startsWith('.git/') ||
      normalized === 'node_modules' ||
      normalized.startsWith('node_modules/')
    ) {
      return true;
    }
    if (this.hasCustomNegations) {
      return false;
    }
    return (
      this.directorySubtreeIgnore.ignores(normalized) ||
      this.directorySubtreeIgnore.ignores(`${normalized}/`)
    );
  }

  /**
   * Check if a relative path should be ignored according to hierarchical rules.
   * 
   * @param relativePath Path relative to rootDir
   * @returns true if path should be ignored, false otherwise
   */
  public isIgnored(relativePath: string): boolean {
    const normalized = relativePath.replace(/\\/g, '/').replace(/^\.\//, '');

    // 1. Global ignore check (default patterns & custom user patterns)
    if (this.globalIgnore.ignores(normalized)) {
      return true;
    }

    if (!this.respectGitignore || this.directoryIgnores.size === 0) {
      return false;
    }

    // 2. Evaluate .gitignore hierarchy
    const segments = normalized.split('/');
    
    // Check ancestor directories from top down.
    // If an ancestor directory is ignored by a rule at or above its level,
    // Git ignores everything within it (child negations cannot override parent dir exclusions).
    let currentRelDir = '.';
    for (let i = 0; i < segments.length - 1; i++) {
      const dirName = segments[i];
      const dirPath = currentRelDir === '.' ? dirName : `${currentRelDir}/${dirName}`;
      
      // Check all active ignores from root down to currentRelDir
      const ancestorDirs = this.getAncestorDirs(currentRelDir);
      for (const anc of ancestorDirs) {
        const ig = this.directoryIgnores.get(anc);
        if (ig) {
          const testPath = anc === '.' ? dirPath : path.posix.relative(anc, dirPath);
          // Check as directory pattern (e.g. dir/)
          if (ig.ignores(`${testPath}/`) || ig.ignores(testPath)) {
            return true;
          }
        }
      }

      currentRelDir = dirPath;
    }

    // 3. Evaluate rules for the file itself from root down to its direct parent directory
    const fileParentDir = segments.length > 1 ? segments.slice(0, -1).join('/') : '.';
    const activeDirs = this.getAncestorDirs(fileParentDir);
    
    let isIgnoredByGitignore = false;

    for (const anc of activeDirs) {
      const ig = this.directoryIgnores.get(anc);
      if (ig) {
        const relToAnc = anc === '.' ? normalized : path.posix.relative(anc, normalized);
        const result = ig.test(relToAnc);
        if (result.ignored) {
          isIgnoredByGitignore = true;
        } else if (result.unignored) {
          isIgnoredByGitignore = false;
        }
      }
    }

    return isIgnoredByGitignore;
  }

  /**
   * Helper to get list of directory paths from '.' down to targetDir.
   */
  private getAncestorDirs(targetDir: string): string[] {
    if (targetDir === '.' || targetDir === '') {
      return ['.'];
    }
    const parts = targetDir.split('/');
    const result: string[] = ['.'];
    let acc = '';
    for (const part of parts) {
      acc = acc === '' ? part : `${acc}/${part}`;
      result.push(acc);
    }
    return result;
  }
}
