import * as path from 'path';
import { ValidatedFile } from '../types.js';
import { LocalDependencyGraph, addGraphEdge, makeEdgeKey } from './types.js';

// ============================================================================
// Public Types & Contracts
// ============================================================================

export interface JavaSourceSpan {
  startOffset: number;
  endOffset: number;
  line: number;
  column: number;
}

export interface JavaPackageDecl {
  name: string;
  span: JavaSourceSpan;
}

export interface JavaImportRef {
  isStatic: boolean;
  isWildcard: boolean;
  /** Qualified target without trailing `.*`, whitespace-normalized around dots. */
  rawTarget: string;
  segments: string[];
  span: JavaSourceSpan;
}

export type JavaTypeKind = 'class' | 'interface' | 'enum' | 'record' | '@interface';

export interface JavaTypeDecl {
  kind: JavaTypeKind;
  simpleName: string;
  /** Dot-separated type name relative to package (e.g. `Outer` or `Outer.Inner`). */
  typePath: string;
  isTopLevel: boolean;
  span: JavaSourceSpan;
}

export interface JavaScanResult {
  /** Exact same UTF-16 length as input source; comments/literals blanked to spaces, \r and \n preserved. */
  stripped: string;
  /** 0-based start offset of each 1-based line (lineStarts[0] === 0). */
  lineStarts: number[];
  /** True if an unclosed block comment, text block, string, or char literal reached EOF or line end. */
  hadUnterminatedConstruct: boolean;
}

export interface JavaCompilationUnit {
  relativePath: string;
  normalizedPath: string;
  isModuleInfo: boolean;
  isPackageInfo: boolean;
  packageDecl: JavaPackageDecl | null;
  hasMalformedPackage: boolean;
  imports: JavaImportRef[];
  types: JavaTypeDecl[];
  /** Identifier tokens observed outside package/import headers in stripped source. */
  referencedIdentifiers: Set<string>;
  hadUnterminatedConstruct: boolean;
}

export type JavaSourceRootKind =
  | 'main'
  | 'test'
  | 'integration-test'
  | 'test-fixtures'
  | 'custom'
  | 'unknown';

export interface JavaSourceRoot {
  sourceRoot: string;
  moduleRoot: string;
  kind: JavaSourceRootKind;
  discovery: 'maven-gradle-conventional' | 'package-suffix' | 'repo-root-fallback';
  /** True when normalizedPath's directory suffix matches packageDecl.name (or packageDecl is null). */
  packagePathMatchesDir: boolean;
}

export interface JavaResolutionDiagnostic {
  fromPath: string;
  reason: 'ambiguous' | 'unresolved' | 'malformed-package' | 'unterminated-literal';
  target?: string;
  candidates?: string[];
  span?: JavaSourceSpan;
}

export interface JavaGraphResolutionResult {
  diagnostics: JavaResolutionDiagnostic[];
}

// ============================================================================
// Constants & Deterministic Helpers
// ============================================================================

const BUILD_DESCRIPTORS = new Set([
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'settings.gradle.kts',
]);

const CONVENTIONAL_SOURCE_ROOT_RE =
  /^(?:(.*)\/)?src\/(main|test|it|integrationTest|integration-test|functionalTest|testFixtures|jmh)\/java\/.+$/;

const JAVA_TYPE_MODIFIERS = new Set([
  'public',
  'protected',
  'private',
  'static',
  'final',
  'abstract',
  'sealed',
  'non-sealed',
  'strictfp',
]);

const JAVA_TYPE_KEYWORDS = new Set(['class', 'interface', 'enum', 'record']);

const JAVA_HEADER_FOLLOW_KEYWORDS = new Set(['extends', 'implements', 'permits']);

const IDENT_START_RE = /[\p{L}_$]/u;
const IDENT_PART_RE = /[\p{L}\p{N}_$]/u;

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

const TEST_SET_NORMALIZED = new Set([
  'test',
  'tests',
  'jmh',
  'jcstress',
  'benchmark',
  'benchmarks',
]);

const TEST_FIXTURES_NORMALIZED = new Set(['testfixtures', 'testfixture']);

const INTEGRATION_TEST_NORMALIZED = new Set([
  'it',
  'e2e',
  'e2etest',
  'e2etests',
  'integrationtest',
  'integrationtests',
  'functionaltest',
  'functionaltests',
  'acceptancetest',
  'acceptancetests',
  'contracttest',
  'contracttests',
  'systemtest',
  'systemtests',
  'smoketest',
  'smoketests',
  'sharedtest',
  'sharedtests',
  'androidtest',
  'androidtests',
]);

const TEST_SUFFIX_WORD_RE = /(?:^|[-_])tests?$|[a-z0-9]Tests?$/;

function classifySourceSetSegment(segment: string): JavaSourceRootKind | null {
  if (!segment) return null;
  const compact = segment.toLowerCase().replace(/[-_]/g, '');
  if (TEST_FIXTURES_NORMALIZED.has(compact)) return 'test-fixtures';
  if (TEST_SET_NORMALIZED.has(compact)) return 'test';
  if (INTEGRATION_TEST_NORMALIZED.has(compact)) return 'integration-test';
  if (TEST_SUFFIX_WORD_RE.test(segment)) return 'integration-test';
  return null;
}

function hasTestSourceRootDir(normalizedPath: string): boolean {
  const parts = normalizedPath.split('/');
  // Inspect directory segments only (exclude filename)
  for (let i = 0; i < parts.length - 1; i++) {
    if (parts[i] === 'src' && i + 1 < parts.length - 1) {
      if (classifySourceSetSegment(parts[i + 1]) !== null) {
        return true;
      }
    }
  }
  return false;
}

function buildLineStarts(source: string): number[] {
  const lineStarts = [0];
  for (let i = 0; i < source.length; i++) {
    const code = source.charCodeAt(i);
    if (code === 10 /* \n */) {
      lineStarts.push(i + 1);
    } else if (code === 13 /* \r */ && source.charCodeAt(i + 1) !== 10 /* \n */) {
      lineStarts.push(i + 1);
    }
  }
  return lineStarts;
}

function offsetToSpan(
  startOffset: number,
  endOffset: number,
  lineStarts: number[]
): JavaSourceSpan {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= startOffset) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return {
    startOffset,
    endOffset,
    line: lo + 1,
    column: startOffset - lineStarts[lo] + 1,
  };
}

// ============================================================================
// Stage 1: Single-Pass Position-Preserving Lexical Scanner
// ============================================================================

/**
 * Strips Java line comments (`//`), block/Javadoc comments (`/* ... *\/`, non-nesting),
 * character literals (`'...'`), string literals (`"..."`), and Java 15+ text blocks (`"""..."""`)
 * while preserving exact UTF-16 length and `\r`/`\n` characters so offsets, lines, and columns
 * remain exact.
 *
 * Known limitation: JLS §3.3 raw `\uXXXX` Unicode-escape preprocessing prior to lexing
 * is intentionally out of scope.
 */
export function stripJavaCommentsAndLiterals(source: string): JavaScanResult {
  const len = source.length;
  const out: string[] = new Array(len);
  const lineStarts = buildLineStarts(source);
  let hadUnterminatedConstruct = false;
  let i = 0;

  const blankChar = (idx: number): void => {
    const ch = source[idx];
    out[idx] = ch === '\n' || ch === '\r' ? ch : ' ';
  };

  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : '';

    // 1. Line comment: // ... (until \n or EOF)
    if (ch === '/' && next === '/') {
      out[i] = ' ';
      out[i + 1] = ' ';
      i += 2;
      while (i < len && source[i] !== '\n' && source[i] !== '\r') {
        out[i] = ' ';
        i++;
      }
      continue;
    }

    // 2. Block or Javadoc comment: /* ... */ (non-nesting; /*/ does not close)
    if (ch === '/' && next === '*') {
      out[i] = ' ';
      out[i + 1] = ' ';
      i += 2;
      let closed = false;
      while (i < len) {
        if (source[i] === '*' && i + 1 < len && source[i + 1] === '/') {
          out[i] = ' ';
          out[i + 1] = ' ';
          i += 2;
          closed = true;
          break;
        }
        blankChar(i);
        i++;
      }
      if (!closed) {
        hadUnterminatedConstruct = true;
      }
      continue;
    }

    // 3. Character literal: '...'
    if (ch === "'") {
      out[i] = ' ';
      i++;
      let closed = false;
      while (i < len) {
        const c = source[i];
        if (c === '\n' || c === '\r') {
          hadUnterminatedConstruct = true;
          break;
        }
        if (c === '\\') {
          out[i] = ' ';
          i++;
          if (i < len && source[i] !== '\n' && source[i] !== '\r') {
            out[i] = ' ';
            i++;
          }
          continue;
        }
        if (c === "'") {
          out[i] = ' ';
          i++;
          closed = true;
          break;
        }
        out[i] = ' ';
        i++;
      }
      if (!closed) {
        hadUnterminatedConstruct = true;
      }
      continue;
    }

    // 4. Java 15+ text block or normal string literal
    if (ch === '"') {
      const isTripleQuote = next === '"' && i + 2 < len && source[i + 2] === '"';
      if (isTripleQuote) {
        // Per JLS §3.10.6, opening `"""` starts a text block ONLY if followed by
        // optional horizontal whitespace ([ \t\f]*) and a line terminator (\r or \n).
        let look = i + 3;
        while (look < len && (source[look] === ' ' || source[look] === '\t' || source[look] === '\f')) {
          look++;
        }
        const opensTextBlock = look < len && (source[look] === '\n' || source[look] === '\r');
        if (opensTextBlock) {
          out[i] = ' ';
          out[i + 1] = ' ';
          out[i + 2] = ' ';
          i += 3;
          let closed = false;
          while (i < len) {
            const c = source[i];
            if (c === '\\') {
              out[i] = ' ';
              i++;
              if (i < len) {
                if (source[i] === '\r' && i + 1 < len && source[i + 1] === '\n') {
                  out[i] = '\r';
                  out[i + 1] = '\n';
                  i += 2;
                } else {
                  blankChar(i);
                  i++;
                }
              }
              continue;
            }
            if (c === '"' && i + 2 < len && source[i + 1] === '"' && source[i + 2] === '"') {
              out[i] = ' ';
              out[i + 1] = ' ';
              out[i + 2] = ' ';
              i += 3;
              closed = true;
              break;
            }
            blankChar(i);
            i++;
          }
          if (!closed) {
            hadUnterminatedConstruct = true;
          }
          continue;
        }
        // Not followed by a line terminator: treat first two quotes as an empty normal string literal `""`.
        out[i] = ' ';
        out[i + 1] = ' ';
        i += 2;
        continue;
      }

      // Normal string literal: "..."
      out[i] = ' ';
      i++;
      let closed = false;
      while (i < len) {
        const c = source[i];
        if (c === '\n' || c === '\r') {
          hadUnterminatedConstruct = true;
          break;
        }
        if (c === '\\') {
          out[i] = ' ';
          i++;
          if (i < len && source[i] !== '\n' && source[i] !== '\r') {
            out[i] = ' ';
            i++;
          }
          continue;
        }
        if (c === '"') {
          out[i] = ' ';
          i++;
          closed = true;
          break;
        }
        out[i] = ' ';
        i++;
      }
      if (!closed) {
        hadUnterminatedConstruct = true;
      }
      continue;
    }

    out[i] = ch;
    i++;
  }

  return {
    stripped: out.join(''),
    lineStarts,
    hadUnterminatedConstruct,
  };
}

// ============================================================================
// Stage 1b: Tokenization, Header Parsing & Declaration-Context Walker
// ============================================================================

interface JavaToken {
  kind: 'ident' | 'symbol';
  value: string;
  start: number;
  end: number;
}

function tokenizeStrippedJava(stripped: string): JavaToken[] {
  const tokens: JavaToken[] = [];
  const len = stripped.length;
  let i = 0;

  while (i < len) {
    const ch = stripped[i];
    if (ch <= ' ' || ch === '\u00a0' || ch === '\ufeff') {
      i++;
      continue;
    }

    // Consume Java numeric literals so suffixes (`100L`, `1.5f`, `2.0D`) and
    // hex/exponent tails (`0xCAFE`, `1e5D`) are never emitted as identifiers.
    if (
      (ch >= '0' && ch <= '9') ||
      (ch === '.' && i + 1 < len && stripped[i + 1] >= '0' && stripped[i + 1] <= '9')
    ) {
      if (ch === '0' && i + 1 < len && (stripped[i + 1] === 'x' || stripped[i + 1] === 'X')) {
        i += 2;
        while (i < len && /[0-9a-fA-F_]/.test(stripped[i])) i++;
        if (i < len && stripped[i] === '.') {
          i++;
          while (i < len && /[0-9a-fA-F_]/.test(stripped[i])) i++;
        }
        if (i < len && (stripped[i] === 'p' || stripped[i] === 'P')) {
          i++;
          if (i < len && (stripped[i] === '+' || stripped[i] === '-')) i++;
          while (i < len && /[0-9_]/.test(stripped[i])) i++;
        }
        if (i < len && /[lLfFdD]/.test(stripped[i])) i++;
        continue;
      }
      if (ch === '0' && i + 1 < len && (stripped[i + 1] === 'b' || stripped[i + 1] === 'B')) {
        i += 2;
        while (i < len && /[01_]/.test(stripped[i])) i++;
        if (i < len && (stripped[i] === 'l' || stripped[i] === 'L')) i++;
        continue;
      }
      while (i < len && /[0-9_]/.test(stripped[i])) i++;
      if (i < len && stripped[i] === '.') {
        i++;
        while (i < len && /[0-9_]/.test(stripped[i])) i++;
      }
      if (i < len && (stripped[i] === 'e' || stripped[i] === 'E')) {
        i++;
        if (i < len && (stripped[i] === '+' || stripped[i] === '-')) i++;
        while (i < len && /[0-9_]/.test(stripped[i])) i++;
      }
      if (i < len && /[lLfFdD]/.test(stripped[i])) i++;
      continue;
    }

    const cp = stripped.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const charStr = String.fromCodePoint(cp);
    if (IDENT_START_RE.test(charStr)) {
      const start = i;
      i += step;
      while (i < len) {
        const partCp = stripped.codePointAt(i)!;
        const partStr = String.fromCodePoint(partCp);
        if (!IDENT_PART_RE.test(partStr)) break;
        i += partCp > 0xffff ? 2 : 1;
      }
      tokens.push({ kind: 'ident', value: stripped.slice(start, i), start, end: i });
      continue;
    }
    tokens.push({ kind: 'symbol', value: charStr, start: i, end: i + step });
    i += step;
  }

  return tokens;
}

function isPotentialTypeDeclStart(prevToken: JavaToken | null, inAnnotationArgs: boolean): boolean {
  if (inAnnotationArgs) return false;
  if (!prevToken) return true;
  if (prevToken.value === '.' ) return false;
  if (prevToken.value === ';' || prevToken.value === '{' || prevToken.value === '}') {
    return true;
  }
  if (prevToken.value === ')') {
    // End of an annotation like @SuppressWarnings("all") class Foo {}
    return true;
  }
  if (prevToken.kind === 'ident' && JAVA_TYPE_MODIFIERS.has(prevToken.value)) {
    return true;
  }
  // Bare marker annotation @Deprecated class Foo {}
  if (prevToken.kind === 'ident') {
    return true;
  }
  return false;
}

/**
 * Parses package declaration, import declarations (single, static, wildcard, static wildcard),
 * top-level and direct member type declarations, and referenced identifier tokens from a Java file.
 *
 * Uses a fail-safe brace-frame state machine (`'top' | 'type' | 'other'`) so local classes,
 * anonymous classes, lambdas, array initializers, annotation arguments, and `.class` literals
 * are never falsely indexed as declared types.
 */
export function parseJavaCompilationUnit(
  relativePath: string,
  source: string
): JavaCompilationUnit {
  const normalizedPath = relativePath.replace(/\\/g, '/');
  const baseName = path.posix.basename(normalizedPath);
  const isModuleInfo = baseName === 'module-info.java';
  const isPackageInfo = baseName === 'package-info.java';

  const scan = stripJavaCommentsAndLiterals(source);
  const tokens = tokenizeStrippedJava(scan.stripped);

  let packageDecl: JavaPackageDecl | null = null;
  let hasMalformedPackage = false;
  const imports: JavaImportRef[] = [];
  const seenImports = new Set<string>();
  const types: JavaTypeDecl[] = [];
  const referencedIdentifiers = new Set<string>();

  if (isModuleInfo) {
    return {
      relativePath,
      normalizedPath,
      isModuleInfo,
      isPackageInfo,
      packageDecl,
      hasMalformedPackage,
      imports,
      types,
      referencedIdentifiers,
      hadUnterminatedConstruct: scan.hadUnterminatedConstruct,
    };
  }

  // Brace-frame stack: only 'top' and direct 'type' frames are eligible for type declaration indexing.
  const braceStack: Array<'top' | 'type' | 'other'> = ['top'];
  const typeNameStack: string[] = [];

  let headerEndReached = false;
  let pendingTypeDecl: { kind: JavaTypeKind; simpleName: string; span: JavaSourceSpan } | null = null;
  let pendingParenDepth = 0;
  let pendingAngleDepth = 0;
  let generalParenDepth = 0;
  let annotationState: 'name' | 'after-name' | 'args' | null = null;
  let annotationParenDepth = 0;
  let prevToken: JavaToken | null = null;
  let sawAssignmentOrArrow = false;

  const parseQualifiedName = (
    startIdx: number,
    allowTrailingWildcard: boolean
  ): { segments: string[]; isWildcard: boolean; endIdx: number; endOffset: number } | null => {
    const segments: string[] = [];
    let isWildcard = false;
    let idx = startIdx;

    if (idx >= tokens.length || tokens[idx].kind !== 'ident') {
      return null;
    }
    segments.push(tokens[idx].value);
    idx++;

    while (idx < tokens.length && tokens[idx].value === '.') {
      idx++;
      if (idx >= tokens.length) return null;
      if (allowTrailingWildcard && tokens[idx].value === '*') {
        isWildcard = true;
        idx++;
        break;
      }
      if (tokens[idx].kind !== 'ident') {
        return null;
      }
      segments.push(tokens[idx].value);
      idx++;
    }

    if (idx >= tokens.length || tokens[idx].value !== ';') {
      return null;
    }
    return {
      segments,
      isWildcard,
      endIdx: idx,
      endOffset: tokens[idx].end,
    };
  };

  const skipToSemicolon = (startIdx: number): number => {
    let idx = startIdx;
    while (idx < tokens.length && tokens[idx].value !== ';' && tokens[idx].value !== '{' && tokens[idx].value !== '}') {
      idx++;
    }
    return idx < tokens.length && tokens[idx].value === ';' ? idx : Math.max(startIdx, idx - 1);
  };

  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx];
    const frame = braceStack[braceStack.length - 1];

    // Advance annotation state machine before checking headers/declarations
    if (annotationState === 'name') {
      if (tok.kind === 'ident') {
        if (prevToken?.value !== '.') {
          referencedIdentifiers.add(tok.value);
        }
        annotationState = 'after-name';
        prevToken = tok;
        continue;
      }
      annotationState = null;
    } else if (annotationState === 'after-name') {
      if (tok.value === '.') {
        annotationState = 'name';
        prevToken = tok;
        continue;
      }
      if (tok.value === '(') {
        annotationState = 'args';
        annotationParenDepth = 1;
        generalParenDepth++;
        prevToken = tok;
        continue;
      }
      annotationState = null;
      // Fall through to process this token outside the annotation
    } else if (annotationState === 'args') {
      if (tok.kind === 'ident') {
        if (prevToken?.value !== '.') {
          referencedIdentifiers.add(tok.value);
        }
        prevToken = tok;
        continue;
      }
      if (tok.value === '(') {
        annotationParenDepth++;
        generalParenDepth++;
        prevToken = tok;
        continue;
      }
      if (tok.value === ')') {
        annotationParenDepth = Math.max(0, annotationParenDepth - 1);
        generalParenDepth = Math.max(0, generalParenDepth - 1);
        if (annotationParenDepth === 0) {
          annotationState = null;
        }
        prevToken = tok;
        continue;
      }
      // Inside annotation arguments, nested `{ ... }` (e.g. array initializers) push 'other'.
      if (tok.value === '{') {
        braceStack.push('other');
        typeNameStack.push('');
      } else if (tok.value === '}' && braceStack.length > 1) {
        braceStack.pop();
        typeNameStack.pop();
      }
      prevToken = tok;
      continue;
    }

    // Package declaration (top frame, before any import or type declaration)
    if (
      frame === 'top' &&
      !headerEndReached &&
      !packageDecl &&
      !hasMalformedPackage &&
      annotationState === null &&
      generalParenDepth === 0 &&
      tok.kind === 'ident' &&
      tok.value === 'package' &&
      (!prevToken || prevToken.value === ';' || prevToken.value === ')' || prevToken.kind === 'ident')
    ) {
      const parsed = parseQualifiedName(idx + 1, false);
      if (parsed && parsed.segments.length > 0) {
        packageDecl = {
          name: parsed.segments.join('.'),
          span: offsetToSpan(tok.start, parsed.endOffset, scan.lineStarts),
        };
        idx = parsed.endIdx;
        prevToken = tokens[idx];
      } else {
        hasMalformedPackage = true;
        idx = skipToSemicolon(idx + 1);
        prevToken = tokens[idx] ?? tok;
      }
      continue;
    }

    // Import declaration (top frame, before any type declaration)
    if (
      frame === 'top' &&
      !headerEndReached &&
      annotationState === null &&
      generalParenDepth === 0 &&
      tok.kind === 'ident' &&
      tok.value === 'import' &&
      (!prevToken || prevToken.value === ';')
    ) {
      let cur = idx + 1;
      let isStatic = false;
      if (cur < tokens.length && tokens[cur].kind === 'ident' && tokens[cur].value === 'static') {
        isStatic = true;
        cur++;
      } else if (
        cur + 1 < tokens.length &&
        tokens[cur].kind === 'ident' &&
        tokens[cur].value === 'module' &&
        tokens[cur + 1].kind === 'ident'
      ) {
        // Explicitly ignore Java 23+ `import module ...;`
        idx = skipToSemicolon(cur + 1);
        prevToken = tokens[idx] ?? tok;
        continue;
      }

      const parsed = parseQualifiedName(cur, true);
      if (parsed && parsed.segments.length > 0) {
        // Static wildcard requires at least an owning type name (valid with 1+ segments);
        // static single-member import requires at least Type.member (2+ segments).
        const validStatic = !isStatic || parsed.isWildcard || parsed.segments.length >= 2;
        if (validStatic) {
          const rawTarget = parsed.segments.join('.');
          const dedupeKey = `${isStatic ? 1 : 0}:${parsed.isWildcard ? 1 : 0}:${rawTarget}`;
          if (!seenImports.has(dedupeKey)) {
            seenImports.add(dedupeKey);
            imports.push({
              isStatic,
              isWildcard: parsed.isWildcard,
              rawTarget,
              segments: parsed.segments,
              span: offsetToSpan(tok.start, parsed.endOffset, scan.lineStarts),
            });
          }
        }
        idx = parsed.endIdx;
        prevToken = tokens[idx];
      } else {
        idx = skipToSemicolon(cur);
        prevToken = tokens[idx] ?? tok;
      }
      continue;
    }

    // Track annotations and `@interface` declarations
    if (tok.value === '@') {
      const nextTok = idx + 1 < tokens.length ? tokens[idx + 1] : null;
      if (
        (frame === 'top' || frame === 'type') &&
        !pendingTypeDecl &&
        !sawAssignmentOrArrow &&
        generalParenDepth === 0 &&
        nextTok &&
        nextTok.kind === 'ident' &&
        nextTok.value === 'interface' &&
        isPotentialTypeDeclStart(prevToken, false)
      ) {
        const nameTok = idx + 2 < tokens.length ? tokens[idx + 2] : null;
        const afterName = idx + 3 < tokens.length ? tokens[idx + 3] : null;
        if (
          nameTok &&
          nameTok.kind === 'ident' &&
          afterName &&
          (afterName.value === '{' || (afterName.kind === 'ident' && JAVA_HEADER_FOLLOW_KEYWORDS.has(afterName.value)))
        ) {
          pendingTypeDecl = {
            kind: '@interface',
            simpleName: nameTok.value,
            span: offsetToSpan(tok.start, nameTok.end, scan.lineStarts),
          };
          pendingParenDepth = 0;
          pendingAngleDepth = 0;
          if (frame === 'top') headerEndReached = true;
          referencedIdentifiers.add(nameTok.value);
          idx += 2;
          prevToken = nameTok;
          continue;
        }
      }
      annotationState = 'name';
      annotationParenDepth = 0;
      prevToken = tok;
      continue;
    }

    // Track referenced identifiers outside package/import headers.
    // Skip member identifiers immediately preceded by `.` (e.g. `Map.Entry`, `obj.Status`)
    // so qualified member accesses do not trigger false same-package/wildcard matches.
    if (tok.kind === 'ident' && prevToken?.value !== '.') {
      referencedIdentifiers.add(tok.value);
    }

    // Detect `class`, `interface`, `enum`, `record` declarations in 'top' or direct 'type' frames
    if (
      (frame === 'top' || frame === 'type') &&
      !pendingTypeDecl &&
      !sawAssignmentOrArrow &&
      generalParenDepth === 0 &&
      tok.kind === 'ident' &&
      JAVA_TYPE_KEYWORDS.has(tok.value) &&
      isPotentialTypeDeclStart(prevToken, false)
    ) {
      // Disambiguate `non-sealed` modifier already tokenized as `non`, `-`, `sealed`
      const nameTok = idx + 1 < tokens.length ? tokens[idx + 1] : null;
      const afterName = idx + 2 < tokens.length ? tokens[idx + 2] : null;
      const validFollow =
        afterName !== null &&
        (afterName.value === '{' ||
          afterName.value === '<' ||
          (tok.value === 'record' && afterName.value === '(') ||
          (afterName.kind === 'ident' && JAVA_HEADER_FOLLOW_KEYWORDS.has(afterName.value)));

      if (nameTok && nameTok.kind === 'ident' && validFollow) {
        pendingTypeDecl = {
          kind: tok.value as JavaTypeKind,
          simpleName: nameTok.value,
          span: offsetToSpan(tok.start, nameTok.end, scan.lineStarts),
        };
        pendingParenDepth = 0;
        pendingAngleDepth = 0;
        if (frame === 'top') headerEndReached = true;
        referencedIdentifiers.add(nameTok.value);
        idx += 1;
        prevToken = nameTok;
        continue;
      }
    }

    // Handle punctuation for pending type headers and brace frames
    if (tok.value === '(') {
      generalParenDepth++;
      if (pendingTypeDecl) pendingParenDepth++;
    } else if (tok.value === ')') {
      generalParenDepth = Math.max(0, generalParenDepth - 1);
      if (pendingTypeDecl) pendingParenDepth = Math.max(0, pendingParenDepth - 1);
    } else if (pendingTypeDecl && tok.value === '<') {
      pendingAngleDepth++;
    } else if (pendingTypeDecl && tok.value === '>') {
      pendingAngleDepth = Math.max(0, pendingAngleDepth - 1);
    } else if (tok.value === '=') {
      if (pendingTypeDecl && pendingParenDepth === 0 && pendingAngleDepth === 0) {
        pendingTypeDecl = null;
      }
      const nextTok = idx + 1 < tokens.length ? tokens[idx + 1] : null;
      if (generalParenDepth === 0 && (!prevToken || !'=!<>'.includes(prevToken.value)) && (!nextTok || nextTok.value !== '=')) {
        sawAssignmentOrArrow = true;
      }
    } else if (tok.value === '>' && prevToken && prevToken.value === '-') {
      if (pendingTypeDecl && pendingParenDepth === 0) {
        pendingTypeDecl = null;
      }
      if (generalParenDepth === 0) {
        sawAssignmentOrArrow = true;
      }
    } else if (tok.value === ';') {
      if (generalParenDepth === 0) {
        pendingTypeDecl = null;
        pendingParenDepth = 0;
        pendingAngleDepth = 0;
        sawAssignmentOrArrow = false;
      }
    } else if (tok.value === '{') {
      if (
        (frame === 'top' || frame === 'type') &&
        pendingTypeDecl &&
        pendingParenDepth === 0 &&
        pendingAngleDepth === 0
      ) {
        const typePath =
          typeNameStack.length > 0 && typeNameStack.every(Boolean)
            ? `${typeNameStack.join('.')}.${pendingTypeDecl.simpleName}`
            : pendingTypeDecl.simpleName;
        types.push({
          kind: pendingTypeDecl.kind,
          simpleName: pendingTypeDecl.simpleName,
          typePath,
          isTopLevel: frame === 'top',
          span: pendingTypeDecl.span,
        });
        braceStack.push('type');
        typeNameStack.push(pendingTypeDecl.simpleName);
      } else {
        braceStack.push('other');
        typeNameStack.push('');
      }
      pendingTypeDecl = null;
      pendingParenDepth = 0;
      pendingAngleDepth = 0;
      sawAssignmentOrArrow = false;
      annotationState = null;
      annotationParenDepth = 0;
    } else if (tok.value === '}') {
      if (braceStack.length > 1) {
        braceStack.pop();
        typeNameStack.pop();
      }
      pendingTypeDecl = null;
      pendingParenDepth = 0;
      pendingAngleDepth = 0;
      sawAssignmentOrArrow = false;
      annotationState = null;
      annotationParenDepth = 0;
    }

    prevToken = tok;
  }

  return {
    relativePath,
    normalizedPath,
    isModuleInfo,
    isPackageInfo,
    packageDecl,
    hasMalformedPackage,
    imports,
    types,
    referencedIdentifiers,
    hadUnterminatedConstruct: scan.hadUnterminatedConstruct,
  };
}

// ============================================================================
// Stage 2: Source-Root & Module Discovery
// ============================================================================

function mapConventionalSetToKind(sourceSet: string): JavaSourceRootKind {
  switch (sourceSet) {
    case 'main':
      return 'main';
    case 'test':
    case 'jmh':
      return 'test';
    case 'it':
    case 'integrationTest':
    case 'integration-test':
    case 'functionalTest':
      return 'integration-test';
    case 'testFixtures':
      return 'test-fixtures';
    default:
      return 'custom';
  }
}

function collectBuildDescriptorDirs(fileSet: Set<string>): Set<string> {
  const dirs = new Set<string>();
  for (const p of fileSet) {
    const norm = p.replace(/\\/g, '/');
    const base = path.posix.basename(norm);
    if (BUILD_DESCRIPTORS.has(base)) {
      const dir = path.posix.dirname(norm);
      dirs.add(dir === '.' ? '' : dir);
    }
  }
  return dirs;
}

function findNearestBuildDir(startDir: string, buildDirs: Set<string>): string {
  let cur = startDir === '.' ? '' : startDir;
  while (true) {
    if (buildDirs.has(cur)) return cur;
    if (!cur) return '';
    const parent = path.posix.dirname(cur);
    cur = parent === '.' ? '' : parent;
  }
}

function inferCustomRootKind(sourceRoot: string, moduleRoot: string): JavaSourceRootKind {
  if (sourceRoot === moduleRoot) {
    return 'custom';
  }
  const rel = moduleRoot
    ? sourceRoot.startsWith(`${moduleRoot}/`)
      ? sourceRoot.slice(moduleRoot.length + 1)
      : sourceRoot
    : sourceRoot;
  const segments = rel.split('/').filter(Boolean);
  const firstSeg = segments[0] || '';
  const checkSeg = firstSeg === 'src' && segments[1] ? segments[1] : firstSeg;

  return classifySourceSetSegment(checkSeg) ?? 'custom';
}

/**
 * Discovers Maven/Gradle conventional source roots, custom package-suffix roots,
 * and module boundaries purely from normalized paths, build descriptors, and
 * declared package names (strictly decoupled from dependency resolution).
 */
export function discoverJavaSourceRoots(
  units: JavaCompilationUnit[],
  fileSet: Set<string>
): Map<string, JavaSourceRoot> {
  const buildDirs = collectBuildDescriptorDirs(fileSet);

  // Pre-seed conventional module prefixes so custom/generated roots inside a module
  // (e.g. `mod-a/gen/...`) align with `mod-a/src/main/java/...` even when only root has pom.xml.
  for (const unit of units) {
    const convMatch = unit.normalizedPath.match(CONVENTIONAL_SOURCE_ROOT_RE);
    if (convMatch && convMatch[1]) {
      buildDirs.add(convMatch[1]);
    }
  }

  const result = new Map<string, JavaSourceRoot>();

  for (const unit of units) {
    const norm = unit.normalizedPath;
    const dir = path.posix.dirname(norm);
    const normDir = dir === '.' ? '' : dir;
    const pkgPath = unit.packageDecl ? unit.packageDecl.name.split('.').join('/') : '';

    // Rule A: Conventional Maven / Gradle source roots (supports arbitrary module nesting)
    const convMatch = norm.match(CONVENTIONAL_SOURCE_ROOT_RE);
    if (convMatch) {
      const moduleRoot = convMatch[1] || '';
      const sourceSet = convMatch[2];
      const sourceRoot = moduleRoot
        ? `${moduleRoot}/src/${sourceSet}/java`
        : `src/${sourceSet}/java`;
      const relDir = normDir === sourceRoot
        ? ''
        : normDir.startsWith(`${sourceRoot}/`)
          ? normDir.slice(sourceRoot.length + 1)
          : '';
      const packagePathMatchesDir = unit.packageDecl ? relDir === pkgPath : relDir === '';

      result.set(norm, {
        sourceRoot,
        moduleRoot,
        kind: mapConventionalSetToKind(sourceSet),
        discovery: 'maven-gradle-conventional',
        packagePathMatchesDir,
      });
      continue;
    }

    // Rule B: Package-suffix inference (custom roots & repos without build-tool config)
    if (unit.packageDecl) {
      let sourceRoot: string | null = null;
      if (normDir === pkgPath) {
        sourceRoot = '';
      } else if (normDir.endsWith(`/${pkgPath}`)) {
        sourceRoot = normDir.slice(0, normDir.length - pkgPath.length - 1);
      }

      if (sourceRoot !== null) {
        const moduleRoot = findNearestBuildDir(sourceRoot, buildDirs);
        result.set(norm, {
          sourceRoot,
          moduleRoot,
          kind: inferCustomRootKind(sourceRoot, moduleRoot),
          discovery: 'package-suffix',
          packagePathMatchesDir: true,
        });
        continue;
      }

      // Mismatched package vs directory layout: record conservatively without guessing sourceRoot.
      result.set(norm, {
        sourceRoot: '',
        moduleRoot: findNearestBuildDir(normDir, buildDirs),
        kind: 'unknown',
        discovery: 'repo-root-fallback',
        packagePathMatchesDir: false,
      });
      continue;
    }

    // Rule C: Default package (no package declaration)
    result.set(norm, {
      sourceRoot: '',
      moduleRoot: findNearestBuildDir(normDir, buildDirs),
      kind: 'unknown',
      discovery: 'repo-root-fallback',
      packagePathMatchesDir: true,
    });
  }

  return result;
}

// ============================================================================
// Decoupled Test Classification (Case-Preserving)
// ============================================================================

/**
 * Classifies Java test source files without lowercasing the class name so
 * production classes like `Audit.java`, `Submit.java`, `Split.java`, `Unit.java`,
 * `Contest.java`, or `Attest.java` are never falsely tagged as tests.
 * Uses case-insensitive extension matching (`.java` / `.JAVA`) to stay consistent
 * with resolver admission.
 */
export function isJavaTestFile(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/');
  const base = path.posix.basename(normalized);
  if (!base.toLowerCase().endsWith('.java')) {
    return false;
  }
  if (hasTestSourceRootDir(normalized)) {
    return true;
  }
  const stem = base.slice(0, -5);
  // Unit-test suffix conventions: *Test, *Tests, *TestCase (exclude bare Test)
  if (/^(?!Test$)[A-Z][A-Za-z0-9_]*(?:Tests?|TestCase)$/.test(stem)) {
    return true;
  }
  // Integration-test suffix conventions: *IT, *ITCase (requires [a-z0-9_] before IT to avoid ALL-CAPS words like PERMIT)
  if (/^[A-Za-z0-9_]*[a-z0-9_]IT(?:Case)?$/.test(stem)) {
    return true;
  }
  // Prefix convention: TestFoo (requires uppercase letter immediately after `Test`)
  if (/^Test[A-Z][A-Za-z0-9_]*$/.test(stem)) {
    return true;
  }
  return false;
}

// ============================================================================
// Stage 3 & 4: Type Index Construction & Deterministic Edge Resolution
// ============================================================================

interface IndexedType {
  unit: JavaCompilationUnit;
  root: JavaSourceRoot;
  decl: JavaTypeDecl;
  fqn: string;
  dir: string;
}

function canSeeSameModule(
  importerKind: JavaSourceRootKind,
  targetKind: JavaSourceRootKind
): boolean {
  switch (importerKind) {
    case 'main':
      return targetKind === 'main' || targetKind === 'custom';
    case 'test':
      return (
        targetKind === 'main' ||
        targetKind === 'custom' ||
        targetKind === 'test' ||
        targetKind === 'test-fixtures'
      );
    case 'integration-test':
      return (
        targetKind === 'main' ||
        targetKind === 'custom' ||
        targetKind === 'test' ||
        targetKind === 'integration-test' ||
        targetKind === 'test-fixtures'
      );
    case 'test-fixtures':
      return targetKind === 'main' || targetKind === 'custom' || targetKind === 'test-fixtures';
    case 'custom':
      return targetKind === 'custom' || targetKind === 'main';
    case 'unknown':
      return targetKind === 'unknown' || targetKind === 'main' || targetKind === 'custom';
  }
}

function canSeeCrossModule(
  importerKind: JavaSourceRootKind,
  targetKind: JavaSourceRootKind,
  targetPackageName: string
): boolean {
  // JLS §7.5 forbids importing types from the unnamed (default) package across compilation units/modules.
  if (targetPackageName === '') {
    return false;
  }

  const isTestConsumer =
    importerKind === 'test' ||
    importerKind === 'integration-test' ||
    importerKind === 'test-fixtures';

  if (targetKind === 'main' || targetKind === 'custom') {
    return true;
  }
  if (targetKind === 'test-fixtures') {
    return isTestConsumer;
  }
  return false;
}

function addJavaEdge(
  graph: LocalDependencyGraph,
  fromOrig: string,
  toOrig: string,
  edgeKind: 'java-import' | 'java-same-package'
): void {
  if (fromOrig === toOrig) return;
  const existing = graph.edgeKinds?.get(makeEdgeKey(fromOrig, toOrig));
  if (existing === 'java-import') {
    // Explicit import strictly takes precedence over implicit same-package coupling.
    return;
  }
  addGraphEdge(graph, fromOrig, toOrig, edgeKind);
}

/**
 * Resolves local static Java dependency edges and returns optional diagnostics
 * for ambiguous, unresolved, malformed, or unterminated cases.
 *
 * Edge-kind contract:
 * - Explicit single-type imports, static single imports, and static wildcard imports
 *   emit `'java-import'` edges directly from the import declaration (even if unused).
 * - Package and type-on-demand wildcard imports (`import pkg.*;`, `import Outer.*;`)
 *   resolve collectively across ALL active wildcard imports and visible modules
 *   (applying module tiering only within the same FQN), emitting `'java-import'`
 *   edges ONLY for referenced, unshadowed, and unambiguous types.
 * - Same-package references emit heuristic `'java-same-package'` edges only when
 *   scoped to the same module (and exact directory for default package), permitted by
 *   the visibility matrix, referenced by simple name, unshadowed, and unambiguous.
 */
export function resolveJavaGraphWithDiagnostics(
  files: ValidatedFile[],
  normalizedToOriginal: Map<string, string>,
  fileSet: Set<string>,
  graph: LocalDependencyGraph,
  emitDiagnostics: boolean = true
): JavaGraphResolutionResult {
  const diagnostics: JavaResolutionDiagnostic[] = [];
  const pushDiag = emitDiagnostics
    ? (d: JavaResolutionDiagnostic): void => {
        diagnostics.push(d);
      }
    : (): void => {};

  const javaFiles = files
    .filter(f => path.posix.extname(f.relativePath.replace(/\\/g, '/')).toLowerCase() === '.java')
    .sort((a, b) => {
      const cmp = compareCodeUnits(a.relativePath.replace(/\\/g, '/'), b.relativePath.replace(/\\/g, '/'));
      return cmp !== 0 ? cmp : compareCodeUnits(a.relativePath, b.relativePath);
    });

  if (javaFiles.length === 0) {
    return { diagnostics };
  }

  const units: JavaCompilationUnit[] = javaFiles.map(f =>
    parseJavaCompilationUnit(f.relativePath, f.content)
  );
  const roots = discoverJavaSourceRoots(units, fileSet);

  // Stage 3: Build deterministic O(1) type indices (prevents O(P^2) same-package and O(N*P) wildcard scans)
  const byFqn = new Map<string, IndexedType[]>();
  const topLevelByPkgName = new Map<string, Map<string, IndexedType[]>>();
  const topLevelByModulePkgName = new Map<string, Map<string, IndexedType[]>>();
  const memberTypesByOwnerFqn = new Map<string, Map<string, IndexedType[]>>();

  const pushToMap = (map: Map<string, IndexedType[]>, key: string, entry: IndexedType): void => {
    let list = map.get(key);
    if (!list) {
      list = [];
      map.set(key, list);
    }
    list.push(entry);
  };

  const pushToNestedMap = (
    outer: Map<string, Map<string, IndexedType[]>>,
    outerKey: string,
    innerKey: string,
    entry: IndexedType
  ): void => {
    let inner = outer.get(outerKey);
    if (!inner) {
      inner = new Map();
      outer.set(outerKey, inner);
    }
    pushToMap(inner, innerKey, entry);
  };

  for (const unit of units) {
    if (unit.hasMalformedPackage) {
      pushDiag({
        fromPath: unit.normalizedPath,
        reason: 'malformed-package',
      });
    }
    if (unit.hadUnterminatedConstruct) {
      pushDiag({
        fromPath: unit.normalizedPath,
        reason: 'unterminated-literal',
      });
    }
    if (unit.isModuleInfo || unit.isPackageInfo) continue;

    const root = roots.get(unit.normalizedPath)!;
    const pkgName = unit.packageDecl?.name ?? '';
    const rawDir = path.posix.dirname(unit.normalizedPath);
    const dir = rawDir === '.' ? '' : rawDir;

    for (const decl of unit.types) {
      const fqn = pkgName ? `${pkgName}.${decl.typePath}` : decl.typePath;
      const entry: IndexedType = { unit, root, decl, fqn, dir };
      pushToMap(byFqn, fqn, entry);

      if (decl.isTopLevel && root.packagePathMatchesDir) {
        pushToNestedMap(topLevelByPkgName, pkgName, decl.simpleName, entry);
        pushToNestedMap(topLevelByModulePkgName, `${root.moduleRoot}\0${pkgName}`, decl.simpleName, entry);
      } else if (!decl.isTopLevel) {
        const lastDot = decl.typePath.lastIndexOf('.');
        const ownerTypePath = decl.typePath.slice(0, lastDot);
        const ownerFqn = pkgName ? `${pkgName}.${ownerTypePath}` : ownerTypePath;
        pushToNestedMap(memberTypesByOwnerFqn, ownerFqn, decl.simpleName, entry);
      }
    }
  }

  const resolveTieredFqn = (
    importer: JavaCompilationUnit,
    importerRoot: JavaSourceRoot,
    importerPkgName: string,
    targetFqn: string,
    span: JavaSourceSpan
  ): string | null => {
    const entries = byFqn.get(targetFqn);
    if (!entries || entries.length === 0) {
      pushDiag({
        fromPath: importer.normalizedPath,
        reason: 'unresolved',
        target: targetFqn,
        span,
      });
      return null;
    }

    const sameModuleFiles = new Set<string>();
    const crossModuleMatchingFiles = new Set<string>();
    const crossModuleAnyFiles = new Set<string>();
    let skippedSelf = false;

    for (const entry of entries) {
      const targetNorm = entry.unit.normalizedPath;
      if (targetNorm === importer.normalizedPath) {
        skippedSelf = true;
        continue;
      }

      const targetPkgName = entry.unit.packageDecl?.name ?? '';
      // JLS §7.5.1 forbids importing from the unnamed package into a named package (same or cross module).
      if (targetPkgName === '' && importerPkgName !== '') {
        continue;
      }

      if (entry.root.moduleRoot === importerRoot.moduleRoot) {
        if (canSeeSameModule(importerRoot.kind, entry.root.kind)) {
          sameModuleFiles.add(targetNorm);
        }
      } else if (canSeeCrossModule(importerRoot.kind, entry.root.kind, targetPkgName)) {
        crossModuleAnyFiles.add(targetNorm);
        if (entry.root.packagePathMatchesDir) {
          crossModuleMatchingFiles.add(targetNorm);
        }
      }
    }

    // Tier 1: same module (abstain strictly on duplicate FQN in same module)
    if (sameModuleFiles.size === 1) {
      return Array.from(sameModuleFiles)[0];
    }
    if (sameModuleFiles.size > 1) {
      pushDiag({
        fromPath: importer.normalizedPath,
        reason: 'ambiguous',
        target: targetFqn,
        candidates: Array.from(sameModuleFiles).sort(compareCodeUnits),
        span,
      });
      return null;
    }

    // Tier 2: cross-module (prefer directory-matching package layouts over mismatched layouts)
    const crossPool =
      crossModuleMatchingFiles.size > 0 ? crossModuleMatchingFiles : crossModuleAnyFiles;
    if (crossPool.size === 1) {
      return Array.from(crossPool)[0];
    }
    if (crossPool.size > 1) {
      pushDiag({
        fromPath: importer.normalizedPath,
        reason: 'ambiguous',
        target: targetFqn,
        candidates: Array.from(crossPool).sort(compareCodeUnits),
        span,
      });
      return null;
    }

    if (!skippedSelf) {
      pushDiag({
        fromPath: importer.normalizedPath,
        reason: 'unresolved',
        target: targetFqn,
        span,
      });
    }
    return null;
  };

  // Stage 4: Resolve edges per compilation unit in deterministic order
  for (const unit of units) {
    if (unit.isModuleInfo) continue;

    const importerRoot = roots.get(unit.normalizedPath)!;
    const fromOrig = normalizedToOriginal.get(unit.normalizedPath) || unit.relativePath;
    const pkgName = unit.packageDecl?.name ?? '';
    const rawImporterDir = path.posix.dirname(unit.normalizedPath);
    const importerDir = rawImporterDir === '.' ? '' : rawImporterDir;

    const explicitlyBoundSimpleNames = new Set<string>();
    const pendingImportEdges = new Set<string>();
    const onDemandWildcards: JavaImportRef[] = [];

    // Pass 1a, 1b, 1c: explicit single-type, static single-member, and static wildcard imports
    for (const imp of unit.imports) {
      if (!imp.isStatic && imp.isWildcard) {
        onDemandWildcards.push(imp);
        continue;
      }

      if (!imp.isStatic && !imp.isWildcard) {
        // Explicit single-type import (declaration-based)
        explicitlyBoundSimpleNames.add(imp.segments[imp.segments.length - 1]);
        const target = resolveTieredFqn(unit, importerRoot, pkgName, imp.rawTarget, imp.span);
        if (target) {
          pendingImportEdges.add(target);
        }
        continue;
      }

      if (imp.isStatic && imp.isWildcard) {
        // Static wildcard import: declaration-based edge to owning type
        const target = resolveTieredFqn(unit, importerRoot, pkgName, imp.rawTarget, imp.span);
        if (target) {
          pendingImportEdges.add(target);
        }
        continue;
      }

      // Static single-member import: check exact FQN first (static nested type),
      // else longest prefix matching a known type in byFqn.
      explicitlyBoundSimpleNames.add(imp.segments[imp.segments.length - 1]);
      if (byFqn.has(imp.rawTarget)) {
        const target = resolveTieredFqn(unit, importerRoot, pkgName, imp.rawTarget, imp.span);
        if (target) {
          pendingImportEdges.add(target);
        }
        continue;
      }

      let resolved = false;
      for (let prefixLen = imp.segments.length - 1; prefixLen >= 1; prefixLen--) {
        const ownerFqn = imp.segments.slice(0, prefixLen).join('.');
        if (byFqn.has(ownerFqn)) {
          const target = resolveTieredFqn(unit, importerRoot, pkgName, ownerFqn, imp.span);
          if (target) {
            pendingImportEdges.add(target);
          }
          resolved = true;
          break;
        }
      }
      if (!resolved) {
        pushDiag({
          fromPath: unit.normalizedPath,
          reason: 'unresolved',
          target: imp.rawTarget,
          span: imp.span,
        });
      }
    }

    // Separate own declared types (shadow BOTH wildcards and same-package siblings — H4!)
    const ownDeclaredTypeNames = new Set<string>();
    for (const decl of unit.types) {
      if (decl.isTopLevel || !decl.typePath.includes('.', decl.typePath.indexOf('.') + 1)) {
        ownDeclaredTypeNames.add(decl.simpleName);
      }
    }

    const modulePkgIndex = importerRoot.packagePathMatchesDir
      ? topLevelByModulePkgName.get(`${importerRoot.moduleRoot}\0${pkgName}`)
      : undefined;

    // Sort referenced identifiers once for deterministic O(refs) lookup in Pass 1d and Pass 2 (H2)
    const refNames = Array.from(unit.referencedIdentifiers).sort(compareCodeUnits);

    // Helper: check if a visible same-package sibling shadows `simpleName` (JLS §7.5.2)
    const hasSamePackageSibling = (simpleName: string): boolean => {
      if (!modulePkgIndex) return false;
      const entries = modulePkgIndex.get(simpleName);
      if (!entries) return false;
      for (const entry of entries) {
        if (!canSeeSameModule(importerRoot.kind, entry.root.kind)) continue;
        if (pkgName === '' && entry.dir !== importerDir) continue;
        if (entry.unit.normalizedPath === unit.normalizedPath) continue;
        return true;
      }
      return false;
    };

    // Pass 1d: Collective package & type-on-demand wildcard resolution (H2, H3, H5)
    // Group candidates by distinct FQN first so module tiering only resolves same-FQN
    // duplicates — distinct packages (e.g. `mod-a: a.Status` vs `mod-b: b.Status`) remain
    // genuinely ambiguous and abstain!
    if (onDemandWildcards.length > 0) {
      for (const simpleName of refNames) {
        if (explicitlyBoundSimpleNames.has(simpleName)) continue;
        if (ownDeclaredTypeNames.has(simpleName)) continue;
        if (hasSamePackageSibling(simpleName)) continue;

        const candidatesByFqn = new Map<
          string,
          { sameModule: Set<string>; crossModule: Set<string>; span: JavaSourceSpan }
        >();

        const addWildcardEntries = (entries: IndexedType[] | undefined, span: JavaSourceSpan): void => {
          if (!entries) return;
          for (const entry of entries) {
            if (entry.unit.normalizedPath === unit.normalizedPath) continue;
            const targetPkgName = entry.unit.packageDecl?.name ?? '';
            if (targetPkgName === '' && pkgName !== '') continue;

            const isSameModule = entry.root.moduleRoot === importerRoot.moduleRoot;
            if (isSameModule) {
              if (!canSeeSameModule(importerRoot.kind, entry.root.kind)) continue;
            } else if (!canSeeCrossModule(importerRoot.kind, entry.root.kind, targetPkgName)) {
              continue;
            }

            let bucket = candidatesByFqn.get(entry.fqn);
            if (!bucket) {
              bucket = { sameModule: new Set(), crossModule: new Set(), span };
              candidatesByFqn.set(entry.fqn, bucket);
            }
            if (isSameModule) {
              bucket.sameModule.add(entry.unit.normalizedPath);
            } else {
              bucket.crossModule.add(entry.unit.normalizedPath);
            }
          }
        };

        for (const imp of onDemandWildcards) {
          // Package wildcard: `import pkg.*;`
          addWildcardEntries(topLevelByPkgName.get(imp.rawTarget)?.get(simpleName), imp.span);
          // Type-import-on-demand: `import Outer.*;` (H5, JLS §7.5.2)
          addWildcardEntries(memberTypesByOwnerFqn.get(imp.rawTarget)?.get(simpleName), imp.span);
        }

        if (candidatesByFqn.size === 0) continue;

        // Per-FQN tiering: pick same-module over cross-module ONLY within the same FQN.
        const survivingFiles = new Set<string>();
        let firstSpan: JavaSourceSpan | undefined;
        let intraFqnAmbiguous = false;

        for (const bucket of candidatesByFqn.values()) {
          if (!firstSpan) firstSpan = bucket.span;
          const winnerPool = bucket.sameModule.size > 0 ? bucket.sameModule : bucket.crossModule;
          if (winnerPool.size > 1) {
            intraFqnAmbiguous = true;
          }
          for (const f of winnerPool) {
            survivingFiles.add(f);
          }
        }

        if (candidatesByFqn.size === 1 && !intraFqnAmbiguous && survivingFiles.size === 1) {
          pendingImportEdges.add(Array.from(survivingFiles)[0]);
        } else {
          pushDiag({
            fromPath: unit.normalizedPath,
            reason: 'ambiguous',
            target: `*.${simpleName}`,
            candidates: Array.from(survivingFiles).sort(compareCodeUnits),
            span: firstSpan,
          });
        }
      }
    }

    // Commit Pass 1 explicit/wildcard import edges first so 'java-import' always takes precedence
    for (const targetNorm of Array.from(pendingImportEdges).sort(compareCodeUnits)) {
      const toOrig = normalizedToOriginal.get(targetNorm) || targetNorm;
      addJavaEdge(graph, fromOrig, toOrig, 'java-import');
    }

    // Pass 2: Same-package heuristic reference-gated edges (O(refs) lookup, honors ownDeclaredTypeNames — H2, H4!)
    if (modulePkgIndex) {
      for (const simpleName of refNames) {
        if (explicitlyBoundSimpleNames.has(simpleName)) continue;
        if (ownDeclaredTypeNames.has(simpleName)) continue;
        const entries = modulePkgIndex.get(simpleName);
        if (!entries) continue;

        const candidates = new Set<string>();
        for (const entry of entries) {
          if (!canSeeSameModule(importerRoot.kind, entry.root.kind)) continue;
          if (pkgName === '' && entry.dir !== importerDir) continue;
          if (entry.unit.normalizedPath === unit.normalizedPath) continue;
          candidates.add(entry.unit.normalizedPath);
        }

        if (candidates.size === 1) {
          const targetNorm = Array.from(candidates)[0];
          const toOrig = normalizedToOriginal.get(targetNorm) || targetNorm;
          addJavaEdge(graph, fromOrig, toOrig, 'java-same-package');
        } else if (candidates.size > 1) {
          pushDiag({
            fromPath: unit.normalizedPath,
            reason: 'ambiguous',
            target: pkgName ? `${pkgName}.${simpleName}` : simpleName,
            candidates: Array.from(candidates).sort(compareCodeUnits),
          });
        }
      }
    }
  }

  return { diagnostics };
}

/**
 * Populates local static Java dependency edges into the provided dependency graph.
 */
export function resolveJavaGraphEdges(
  files: ValidatedFile[],
  normalizedToOriginal: Map<string, string>,
  fileSet: Set<string>,
  graph: LocalDependencyGraph
): void {
  resolveJavaGraphWithDiagnostics(files, normalizedToOriginal, fileSet, graph, false);
}
