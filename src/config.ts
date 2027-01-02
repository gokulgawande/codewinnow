import * as fs from 'fs';
import * as path from 'path';
import { ConfigFileOptions, OutputFormat } from './types.js';
import { isModelSupported, getSupportedModelIds } from './tokenizer.js';

/** Canonical configuration filenames checked in exact order of precedence */
export const PRIMARY_CONFIG_FILENAMES = ['.codewinnowrc', '.codewinnow.json', '.codewinnowrc.json'] as const;

/** Legacy configuration filenames supported as backward-compatibility fallback */
export const LEGACY_CONFIG_FILENAMES = ['.ctxforgerc', '.ctxforge.json', '.ctxforgerc.json'] as const;

export const CONFIG_FILENAMES = [...PRIMARY_CONFIG_FILENAMES, ...LEGACY_CONFIG_FILENAMES];

function isWithinDirectory(resolvedPath: string, realRootDir: string): boolean {
  const normalizedResolved = path.resolve(resolvedPath);
  const normalizedRoot = path.resolve(realRootDir);
  if (normalizedResolved === normalizedRoot) {
    return true;
  }
  const prefix = normalizedRoot.endsWith(path.sep) ? normalizedRoot : normalizedRoot + path.sep;
  return normalizedResolved.startsWith(prefix);
}

/**
 * Validate and root-confine a config-supplied manifest path against the target repository root.
 * Rejects absolute paths, home-relative (~) paths, parent-directory escapes, and symlinks
 * whose target resolves outside the target root (or symlinked manifest files themselves).
 */
export function resolveConfinedConfigManifestPath(
  manifestValue: string,
  targetDir: string,
  sourcePath: string
): string {
  const trimmed = manifestValue.trim();
  if (!trimmed) {
    throw new Error(`Invalid "manifest" in ${sourcePath}: must be a non-empty string file path`);
  }

  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    throw new Error(`Invalid "manifest" in ${sourcePath}: home-relative paths are not allowed in repository config`);
  }

  if (path.isAbsolute(trimmed) || /^[a-zA-Z]:/.test(trimmed) || trimmed.startsWith('\\\\')) {
    throw new Error(`Invalid "manifest" in ${sourcePath}: absolute paths are not allowed in repository config`);
  }

  const absoluteRoot = path.resolve(targetDir);
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(absoluteRoot);
  } catch {
    realRoot = absoluteRoot;
  }

  const candidate = path.resolve(realRoot, trimmed);
  if (!isWithinDirectory(candidate, realRoot) || candidate === realRoot) {
    throw new Error(`Invalid "manifest" in ${sourcePath}: path "${trimmed}" escapes the target directory`);
  }

  // Reject a manifest path that is itself a symlink (existing or dangling)
  try {
    const stat = fs.lstatSync(candidate);
    if (stat.isSymbolicLink()) {
      throw new Error(`Invalid "manifest" in ${sourcePath}: symlink manifest targets are not allowed in repository config`);
    }
  } catch (err) {
    if (!(err instanceof Error && 'code' in err && err.code === 'ENOENT')) {
      throw err;
    }
  }

  // Walk upward to the deepest existing ancestor and verify its realpath stays within realRoot
  let ancestor = candidate;
  const trailingSegments: string[] = [];
  while (true) {
    try {
      fs.lstatSync(ancestor);
      break;
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
        const parent = path.dirname(ancestor);
        if (parent === ancestor) {
          throw new Error(`Invalid "manifest" in ${sourcePath}: path "${trimmed}" escapes the target directory`);
        }
        trailingSegments.unshift(path.basename(ancestor));
        ancestor = parent;
        continue;
      }
      throw err;
    }
  }

  const realAncestor = fs.realpathSync(ancestor);
  if (!isWithinDirectory(realAncestor, realRoot)) {
    throw new Error(`Invalid "manifest" in ${sourcePath}: path "${trimmed}" escapes the target directory via symlink`);
  }

  const confinedPath = path.resolve(realAncestor, ...trailingSegments);
  if (!isWithinDirectory(confinedPath, realRoot) || confinedPath === realRoot) {
    throw new Error(`Invalid "manifest" in ${sourcePath}: path "${trimmed}" escapes the target directory`);
  }

  return confinedPath;
}

/**
 * Validate and normalize configuration object
 */
export function validateConfigObject(parsed: Record<string, unknown>, sourcePath: string): ConfigFileOptions {
  const options: ConfigFileOptions = {};

  if ('ignore' in parsed && parsed.ignore !== undefined) {
    if (Array.isArray(parsed.ignore)) {
      options.ignore = parsed.ignore.map((s: unknown) => String(s).trim()).filter(Boolean);
    } else if (typeof parsed.ignore === 'string') {
      options.ignore = parsed.ignore.split(',').map((s: string) => s.trim()).filter(Boolean);
    } else {
      throw new Error(`Invalid "ignore" in ${sourcePath}: must be an array of strings or comma-separated string`);
    }
  }

  if ('format' in parsed && parsed.format !== undefined) {
    if (typeof parsed.format === 'string') {
      const normalized = parsed.format.toLowerCase().trim();
      if (normalized === 'markdown' || normalized === 'xml') {
        options.format = normalized as OutputFormat;
      } else {
        throw new Error(`Invalid "format" in ${sourcePath}: must be 'markdown' or 'xml' (received "${parsed.format}")`);
      }
    } else {
      throw new Error(`Invalid "format" in ${sourcePath}: must be a string ('markdown' or 'xml')`);
    }
  }

  if ('model' in parsed && parsed.model !== undefined) {
    if (typeof parsed.model === 'string') {
      const modelName = parsed.model.trim();
      if (!isModelSupported(modelName)) {
        const supported = getSupportedModelIds().join(', ');
        throw new Error(`Invalid "model" in ${sourcePath}: unknown model "${modelName}". Supported models: ${supported}`);
      }
      options.model = modelName;
    } else {
      throw new Error(`Invalid "model" in ${sourcePath}: must be a string`);
    }
  }

  if ('maxFileSize' in parsed && parsed.maxFileSize !== undefined) {
    if (typeof parsed.maxFileSize === 'number' && !isNaN(parsed.maxFileSize) && parsed.maxFileSize > 0) {
      options.maxFileSize = parsed.maxFileSize;
    } else {
      throw new Error(`Invalid "maxFileSize" in ${sourcePath}: must be a positive number (MB)`);
    }
  }

  if ('maxTotalSize' in parsed && parsed.maxTotalSize !== undefined) {
    if (typeof parsed.maxTotalSize === 'number' && !isNaN(parsed.maxTotalSize) && parsed.maxTotalSize > 0) {
      options.maxTotalSize = parsed.maxTotalSize;
    } else {
      throw new Error(`Invalid "maxTotalSize" in ${sourcePath}: must be a positive number (MB)`);
    }
  }

  if ('maxOutputTokens' in parsed && parsed.maxOutputTokens !== undefined) {
    if (typeof parsed.maxOutputTokens === 'number' && Number.isInteger(parsed.maxOutputTokens) && parsed.maxOutputTokens > 0) {
      options.maxOutputTokens = parsed.maxOutputTokens;
    } else {
      throw new Error(`Invalid "maxOutputTokens" in ${sourcePath}: must be a positive integer`);
    }
  }

  if ('manifest' in parsed && parsed.manifest !== undefined) {
    if (typeof parsed.manifest === 'string' && parsed.manifest.trim().length > 0) {
      options.manifest = parsed.manifest.trim();
    } else {
      throw new Error(`Invalid "manifest" in ${sourcePath}: must be a non-empty string file path`);
    }
  }

  return options;
}

/**
 * Load configuration from .codewinnowrc, .codewinnow.json, .codewinnowrc.json
 * (or legacy .ctxforgerc / .ctxforge.json fallback) in the target directory.
 * Primary .codewinnow* configuration files take strict precedence over legacy files.
 */
export function loadConfigFile(targetDir: string): ConfigFileOptions | null {
  const absoluteDir = path.resolve(targetDir);

  for (const filename of CONFIG_FILENAMES) {
    const configPath = path.join(absoluteDir, filename);
    if (!fs.existsSync(configPath)) {
      continue;
    }

    const content = fs.readFileSync(configPath, 'utf-8').trim();
    if (!content) {
      continue;
    }

    const isExplicitJson = filename.endsWith('.json') || content.startsWith('{');

    if (isExplicitJson) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(content);
      } catch (err) {
        throw new Error(`Malformed JSON in configuration file "${filename}": ${err instanceof Error ? err.message : String(err)}`);
      }

      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error(`Configuration file "${filename}" must contain a JSON object`);
      }

      const validated = validateConfigObject(parsed as Record<string, unknown>, filename);
      if (validated.manifest !== undefined) {
        validated.manifest = resolveConfinedConfigManifestPath(validated.manifest, absoluteDir, filename);
      }
      return validated;
    } else {
      // Plaintext line-delimited ignore patterns
      const lines = content
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0 && !line.startsWith('#'));

      if (lines.length > 0) {
        return { ignore: lines };
      }
    }
  }

  return null;
}
