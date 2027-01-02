import * as path from 'path';
import { ValidatedFile } from '../types.js';
import { LocalDependencyGraph, addGraphEdge, makeEdgeKey } from './types.js';

const SQL_EXTENSIONS = new Set(['.sql']);
const YAML_EXTENSIONS = new Set(['.yml', '.yaml']);
const PYTHON_EXTENSIONS = new Set(['.py']);

export interface ParsedSqlIdentifier {
  raw: string;
  parts: string[];
  table: string;
  schema: string | null;
}

export interface DbtRefExtraction {
  refs: string[];
  sources: Array<{ source: string; table: string }>;
  strippedSql: string;
  dynamicJinjaAbstentions: number;
}

export interface SqlObjectEntry {
  origPath: string;
  normPath: string;
  schemaLower: string | null;
  tableLower: string;
}

const JINJA_REF_RE = /^\s*ref\s*\(\s*(['"])([^'"]+)\1\s*\)\s*$/;
const JINJA_SOURCE_RE = /^\s*source\s*\(\s*(['"])([^'"]+)\1\s*,\s*(['"])([^'"]+)\3\s*\)\s*$/;
const JINJA_BLOCK_START_RE = /^\s*(for|if|elif|else|macro)\b/;
const JINJA_BLOCK_END_RE = /^\s*(endfor|endif|endmacro)\b/;

const IDENT_PART_SRC = '(?:"([^"]+)"|`([^`]+)`|\\[([^\\]]+)\\]|([A-Za-z_][A-Za-z0-9_$]*))';
const QUALIFIED_IDENT_SRC = `${IDENT_PART_SRC}(?:\\s*\\.\\s*${IDENT_PART_SRC}){0,2}`;

function unquoteIdentToken(rawToken: string): string {
  const t = rawToken.trim();
  if (
    (t.startsWith('"') && t.endsWith('"')) ||
    (t.startsWith('`') && t.endsWith('`')) ||
    (t.startsWith('[') && t.endsWith(']'))
  ) {
    return t.slice(1, -1);
  }
  return t;
}

function parseQualifiedIdentifier(raw: string): ParsedSqlIdentifier | null {
  const partRe = new RegExp(IDENT_PART_SRC, 'g');
  const parts: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = partRe.exec(raw)) !== null) {
    const val = match[1] ?? match[2] ?? match[3] ?? match[4];
    if (val !== undefined) {
      parts.push(val);
    }
  }
  if (parts.length === 0) return null;
  const table = parts[parts.length - 1];
  const schema = parts.length >= 2 ? parts[parts.length - 2] : null;
  return { raw: raw.trim(), parts, table, schema };
}

/**
 * Matches a PostgreSQL dollar-quote delimiter at `idx` (`$$` or `$tag$`).
 * Returns the full delimiter string if present, or `null`.
 */
function matchDollarQuoteTag(text: string, idx: number): string | null {
  if (text[idx] !== '$') return null;
  const len = text.length;
  let j = idx + 1;
  if (j < len && text[j] === '$') {
    return '$$';
  }
  if (j < len && /[A-Za-z_]/.test(text[j])) {
    j++;
    while (j < len && /[A-Za-z0-9_]/.test(text[j])) {
      j++;
    }
    if (j < len && text[j] === '$') {
      return text.slice(idx, j + 1);
    }
  }
  return null;
}

/**
 * Skips a PostgreSQL escape string `E'...'` / `e'...'` starting at `idx`,
 * returning the index immediately after the closing quote (or EOF).
 */
function skipEscapeString(text: string, idx: number, preserveNewlinesOut?: string[]): number {
  const len = text.length;
  let i = idx + 2;
  while (i < len) {
    if (text[i] === '\\' && i + 1 < len) {
      if (preserveNewlinesOut && text[i + 1] === '\n') preserveNewlinesOut.push('\n');
      i += 2;
      continue;
    }
    if (text[i] === "'") {
      if (i + 1 < len && text[i + 1] === "'") {
        i += 2;
        continue;
      }
      return i + 1;
    }
    if (preserveNewlinesOut && text[i] === '\n') preserveNewlinesOut.push('\n');
    i++;
  }
  return len;
}

/**
 * Registers a SQL/dbt graph edge with `dbt-ref` taking precedence over `sql-lineage`
 * for the same `(fromPath, toPath)` pair regardless of emission order.
 */
function addSqlGraphEdge(
  graph: LocalDependencyGraph,
  fromPath: string,
  toPath: string,
  edgeKind: 'dbt-ref' | 'sql-lineage'
): void {
  const existing = graph.edgeKinds?.get(makeEdgeKey(fromPath, toPath));
  if (edgeKind === 'sql-lineage' && existing === 'dbt-ref') {
    return;
  }
  addGraphEdge(graph, fromPath, toPath, edgeKind);
}

/**
 * Pass 1: Extracts dbt `{{ ref(...) }}` and `{{ source(...) }}` calls from Jinja blocks
 * outside SQL comments, SQL string literals (including `E'...'` and dollar-quoted strings),
 * and dynamic Jinja control blocks (`for`/`if`/`macro`), returning the SQL text with Jinja
 * comments, tags, and expressions blanked out.
 */
export function extractJinjaAndStrip(content: string): DbtRefExtraction {
  const refs: string[] = [];
  const sources: Array<{ source: string; table: string }> = [];
  let dynamicJinjaAbstentions = 0;

  const out: string[] = [];
  const len = content.length;
  let i = 0;
  let controlDepth = 0;

  while (i < len) {
    const ch = content[i];
    const next = i + 1 < len ? content[i + 1] : '';

    // SQL line comment: preserve text for Pass 2 stripping, but do not parse Jinja inside
    if (ch === '-' && next === '-') {
      const start = i;
      i += 2;
      while (i < len && content[i] !== '\n' && content[i] !== '\r') {
        i++;
      }
      out.push(content.slice(start, i));
      continue;
    }

    // SQL block comment: preserve text for Pass 2 stripping, but do not parse Jinja inside
    if (ch === '/' && next === '*') {
      const start = i;
      i += 2;
      while (i < len) {
        if (content[i] === '*' && i + 1 < len && content[i + 1] === '/') {
          i += 2;
          break;
        }
        i++;
      }
      out.push(content.slice(start, i));
      continue;
    }

    // Dollar-quoted string literal ($$...$$ or $tag$...$tag$): preserve for Pass 2, ignore Jinja inside
    if (ch === '$') {
      const tag = matchDollarQuoteTag(content, i);
      if (tag) {
        const start = i;
        const closeIdx = content.indexOf(tag, i + tag.length);
        i = closeIdx === -1 ? len : closeIdx + tag.length;
        out.push(content.slice(start, i));
        continue;
      }
    }

    // PostgreSQL-style escape string E'...': preserve for Pass 2, ignore Jinja inside
    if ((ch === 'E' || ch === 'e') && next === "'") {
      const prev = i > 0 ? content[i - 1] : '';
      if (!/[A-Za-z0-9_$]/.test(prev)) {
        const start = i;
        i = skipEscapeString(content, i);
        out.push(content.slice(start, i));
        continue;
      }
    }

    // SQL single-quoted string literal: preserve for Pass 2 stripping, ignore Jinja inside
    if (ch === "'") {
      const start = i;
      i++;
      while (i < len) {
        if (content[i] === "'") {
          if (i + 1 < len && content[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      out.push(content.slice(start, i));
      continue;
    }

    // Jinja comment {# ... #}
    if (ch === '{' && next === '#') {
      i += 2;
      while (i < len) {
        if (content[i] === '#' && i + 1 < len && content[i + 1] === '}') {
          i += 2;
          break;
        }
        if (content[i] === '\n') out.push('\n');
        i++;
      }
      out.push(' ');
      continue;
    }

    // Jinja control block {% ... %}
    if (ch === '{' && next === '%') {
      const start = i + 2;
      i += 2;
      let inner = '';
      while (i < len) {
        if (content[i] === '%' && i + 1 < len && content[i + 1] === '}') {
          inner = content.slice(start, i);
          i += 2;
          break;
        }
        if (content[i] === '\n') out.push('\n');
        i++;
      }
      const trimmed = inner.replace(/^-|-$/g, '').trim();
      if (JINJA_BLOCK_END_RE.test(trimmed)) {
        if (controlDepth > 0) controlDepth--;
      } else if (JINJA_BLOCK_START_RE.test(trimmed)) {
        // `elif`/`else` stay at same depth if already inside a control block
        if (/^(elif|else)\b/.test(trimmed)) {
          if (controlDepth === 0) controlDepth = 1;
        } else {
          controlDepth++;
        }
      }
      out.push(' ');
      continue;
    }

    // Jinja expression {{ ... }}
    if (ch === '{' && next === '{') {
      const start = i + 2;
      i += 2;
      let inner = '';
      while (i < len) {
        if (content[i] === '}' && i + 1 < len && content[i + 1] === '}') {
          inner = content.slice(start, i);
          i += 2;
          break;
        }
        if (content[i] === '\n') out.push('\n');
        i++;
      }
      const expr = inner.replace(/^-|-$/g, '').trim();
      if (controlDepth > 0) {
        if (/\b(ref|source)\s*\(/.test(expr)) {
          dynamicJinjaAbstentions++;
        }
      } else {
        const refMatch = JINJA_REF_RE.exec(expr);
        if (refMatch) {
          refs.push(refMatch[2]);
        } else {
          const srcMatch = JINJA_SOURCE_RE.exec(expr);
          if (srcMatch) {
            sources.push({ source: srcMatch[2], table: srcMatch[4] });
          } else if (/\b(ref|source)\s*\(/.test(expr)) {
            dynamicJinjaAbstentions++;
          }
        }
      }
      out.push(' ');
      continue;
    }

    out.push(ch);
    i++;
  }

  return {
    refs,
    sources,
    strippedSql: out.join(''),
    dynamicJinjaAbstentions,
  };
}

/**
 * Pass 2: Strips SQL `--` line comments, `/* *\/` block comments, single-quoted string literals,
 * `E'...'` escape strings, and dollar-quoted strings (`$$...$$`, `$tag$...$tag$`).
 * Preserves newlines and leaves quoted identifiers (`"x"`, `` `x` ``, `[x]`) intact.
 */
export function stripSqlCommentsAndStrings(sql: string): string {
  const out: string[] = [];
  const len = sql.length;
  let i = 0;

  while (i < len) {
    const ch = sql[i];
    const next = i + 1 < len ? sql[i + 1] : '';

    if (ch === '-' && next === '-') {
      i += 2;
      while (i < len && sql[i] !== '\n' && sql[i] !== '\r') {
        i++;
      }
      out.push(' ');
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len) {
        if (sql[i] === '*' && i + 1 < len && sql[i + 1] === '/') {
          i += 2;
          break;
        }
        if (sql[i] === '\n') out.push('\n');
        i++;
      }
      out.push(' ');
      continue;
    }

    // Dollar-quoted string literal ($$...$$ or $tag$...$tag$)
    if (ch === '$') {
      const tag = matchDollarQuoteTag(sql, i);
      if (tag) {
        const closeIdx = sql.indexOf(tag, i + tag.length);
        const end = closeIdx === -1 ? len : closeIdx + tag.length;
        for (let k = i; k < end; k++) {
          if (sql[k] === '\n') out.push('\n');
        }
        out.push(' ');
        i = end;
        continue;
      }
    }

    // PostgreSQL-style escape string E'...'
    if ((ch === 'E' || ch === 'e') && next === "'") {
      const prev = i > 0 ? sql[i - 1] : '';
      if (!/[A-Za-z0-9_$]/.test(prev)) {
        i = skipEscapeString(sql, i, out);
        out.push(' ');
        continue;
      }
    }

    // Standard SQL single-quoted string literal ('...' with '' escape)
    if (ch === "'") {
      i++;
      while (i < len) {
        if (sql[i] === "'") {
          if (i + 1 < len && sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        if (sql[i] === '\n') out.push('\n');
        i++;
      }
      out.push(' ');
      continue;
    }

    out.push(ch);
    i++;
  }

  return out.join('');
}

/**
 * Extracts dbt YAML source definitions (`sources:` -> `- name: <src>` -> `tables:` -> `- name: <tbl>`).
 */
function parseDbtYamlSources(content: string): Array<{ source: string; table: string }> {
  const results: Array<{ source: string; table: string }> = [];
  const lines = content.split(/\r?\n/);

  let sourcesIndent: number | null = null;
  let currentSource: string | null = null;
  let sourceItemIndent: number | null = null;
  let tablesIndent: number | null = null;
  let tableItemIndent: number | null = null;

  for (const rawLine of lines) {
    // Strip YAML line comments outside quotes
    const trimmedCheck = rawLine.trim();
    if (!trimmedCheck || trimmedCheck.startsWith('#')) {
      continue;
    }

    const indent = rawLine.length - rawLine.trimStart().length;
    const stripped = trimmedCheck.replace(/\s+#.*$/, '').trim();

    if (sourcesIndent !== null && indent <= sourcesIndent && !/^sources\s*:/.test(stripped)) {
      sourcesIndent = null;
      currentSource = null;
      sourceItemIndent = null;
      tablesIndent = null;
      tableItemIndent = null;
    }

    if (/^sources\s*:\s*$/.test(stripped)) {
      sourcesIndent = indent;
      currentSource = null;
      sourceItemIndent = null;
      tablesIndent = null;
      tableItemIndent = null;
      continue;
    }

    if (sourcesIndent === null) continue;

    if (tablesIndent !== null && indent <= tablesIndent && !/^tables\s*:/.test(stripped)) {
      tablesIndent = null;
      tableItemIndent = null;
    }

    // Source item: `- name: <source>` (only at the source list's own indent level)
    if (tablesIndent === null) {
      const srcMatch = /^-\s*name\s*:\s*(['"]?)([A-Za-z0-9_.-]+)\1\s*$/.exec(stripped);
      if (srcMatch && (sourceItemIndent === null || indent === sourceItemIndent)) {
        currentSource = srcMatch[2];
        sourceItemIndent = indent;
        continue;
      }
      if (/^tables\s*:\s*$/.test(stripped) && currentSource !== null) {
        tablesIndent = indent;
        tableItemIndent = null;
        continue;
      }
      continue;
    }

    // Table item under `tables:` — ignore nested entries (e.g. `columns: - name: id`)
    const tblMatch = /^-\s*name\s*:\s*(['"]?)([A-Za-z0-9_.-]+)\1\s*$/.exec(stripped);
    if (tblMatch && currentSource !== null && indent > tablesIndent) {
      if (tableItemIndent === null) {
        tableItemIndent = indent;
      }
      if (indent === tableItemIndent) {
        results.push({ source: currentSource, table: tblMatch[2] });
      }
    }
  }

  return results;
}

/**
 * Extracts CTE names defined via `WITH [RECURSIVE] cte_name [(...)] AS ( ... )`
 * including chained CTEs separated by commas after balanced body parentheses.
 */
function extractCteNames(strippedSql: string): Set<string> {
  const ctes = new Set<string>();
  const len = strippedSql.length;
  const withRe = /\bWITH(?:\s+RECURSIVE)?\s+/gi;
  let withMatch: RegExpExecArray | null;

  while ((withMatch = withRe.exec(strippedSql)) !== null) {
    let pos = withMatch.index + withMatch[0].length;
    while (pos < len) {
      while (pos < len && /\s/.test(strippedSql[pos])) pos++;
      const identRe = new RegExp(`^${IDENT_PART_SRC}`);
      const identMatch = identRe.exec(strippedSql.slice(pos));
      if (!identMatch) break;

      const cteName = unquoteIdentToken(identMatch[0]).toLowerCase();
      pos += identMatch[0].length;
      while (pos < len && /\s/.test(strippedSql[pos])) pos++;

      // Optional column list: cte(col1, col2)
      if (strippedSql[pos] === '(') {
        let depth = 1;
        pos++;
        while (pos < len && depth > 0) {
          if (strippedSql[pos] === '(') depth++;
          else if (strippedSql[pos] === ')') depth--;
          pos++;
        }
        while (pos < len && /\s/.test(strippedSql[pos])) pos++;
      }

      const asMatch = /^AS\b/i.exec(strippedSql.slice(pos));
      if (!asMatch) break;
      pos += asMatch[0].length;
      while (pos < len && /\s/.test(strippedSql[pos])) pos++;

      // Optional PostgreSQL NOT MATERIALIZED / MATERIALIZED
      const matMatch = /^(?:NOT\s+)?MATERIALIZED\b/i.exec(strippedSql.slice(pos));
      if (matMatch) {
        pos += matMatch[0].length;
        while (pos < len && /\s/.test(strippedSql[pos])) pos++;
      }

      if (strippedSql[pos] !== '(') break;
      ctes.add(cteName);

      // Skip balanced CTE body
      let depth = 1;
      pos++;
      while (pos < len && depth > 0) {
        if (strippedSql[pos] === '(') depth++;
        else if (strippedSql[pos] === ')') depth--;
        pos++;
      }

      while (pos < len && /\s/.test(strippedSql[pos])) pos++;
      if (strippedSql[pos] === ',') {
        pos++;
        continue;
      }
      break;
    }
  }

  return ctes;
}

/**
 * Extracts CREATE [OR REPLACE] [LOCAL|GLOBAL] [TEMP|TEMPORARY] (TABLE|[MATERIALIZED] VIEW) [IF NOT EXISTS] definitions.
 */
function extractCreatedObjects(strippedSql: string): {
  permanent: ParsedSqlIdentifier[];
  tempNames: Set<string>;
} {
  const permanent: ParsedSqlIdentifier[] = [];
  const tempNames = new Set<string>();
  const createRe = new RegExp(
    `\\bCREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:(?:LOCAL|GLOBAL)\\s+)?(?:(TEMP|TEMPORARY)\\s+)?(?:(?:MATERIALIZED\\s+)?VIEW|TABLE)\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${QUALIFIED_IDENT_SRC})`,
    'gi'
  );

  let match: RegExpExecArray | null;
  while ((match = createRe.exec(strippedSql)) !== null) {
    const isTemp = Boolean(match[1]);
    const parsed = parseQualifiedIdentifier(match[2]);
    if (!parsed) continue;
    if (isTemp) {
      tempNames.add(parsed.table.toLowerCase());
    } else {
      permanent.push(parsed);
    }
  }

  return { permanent, tempNames };
}

/**
 * Extracts SQL table references from FROM, JOIN, INSERT INTO, UPDATE, and DELETE FROM clauses.
 * Excludes subquery starts `(`, table functions (`ident(`), and SQL keywords that cannot be tables.
 */
const NON_TABLE_KEYWORDS = new Set([
  'select',
  'values',
  'lateral',
  'unnest',
  'set',
  'where',
  'only',
]);

/**
 * Blanks out `FROM` keywords at depth 1 inside special-form SQL functions
 * (`EXTRACT`, `TRIM`, `SUBSTRING`, `OVERLAY`) so their argument separator is
 * never treated as a table reference (while keeping nested subqueries intact).
 */
function maskSpecialFormFromKeywords(strippedSql: string): string {
  const chars = strippedSql.split('');
  const fnRe = /\b(?:EXTRACT|TRIM|SUBSTRING|OVERLAY)\s*\(/gi;
  let match: RegExpExecArray | null;

  while ((match = fnRe.exec(strippedSql)) !== null) {
    let depth = 1;
    let i = match.index + match[0].length;
    while (i < strippedSql.length && depth > 0) {
      const ch = strippedSql[i];
      if (ch === '(') {
        depth++;
        i++;
        continue;
      }
      if (ch === ')') {
        depth--;
        i++;
        continue;
      }
      if (depth === 1 && (ch === 'F' || ch === 'f')) {
        const prev = i > 0 ? strippedSql[i - 1] : '';
        const next = i + 4 < strippedSql.length ? strippedSql[i + 4] : '';
        if (
          strippedSql.slice(i, i + 4).toUpperCase() === 'FROM' &&
          !/[A-Za-z0-9_$]/.test(prev) &&
          !/[A-Za-z0-9_$]/.test(next)
        ) {
          chars[i] = ' ';
          chars[i + 1] = ' ';
          chars[i + 2] = ' ';
          chars[i + 3] = ' ';
          i += 4;
          continue;
        }
      }
      i++;
    }
  }

  return chars.join('');
}

function extractTableReferences(strippedSql: string): ParsedSqlIdentifier[] {
  const maskedSql = maskSpecialFormFromKeywords(strippedSql);
  const refs: ParsedSqlIdentifier[] = [];
  const refRe = new RegExp(
    `\\b(?:FROM|JOIN|INSERT\\s+INTO|UPDATE|DELETE\\s+FROM)\\s+(?:ONLY\\s+)?(${QUALIFIED_IDENT_SRC})`,
    'gi'
  );

  let match: RegExpExecArray | null;
  while ((match = refRe.exec(maskedSql)) !== null) {
    const rawIdent = match[1];
    const afterIdx = match.index + match[0].length;
    let lookIdx = afterIdx;
    while (lookIdx < maskedSql.length && /\s/.test(maskedSql[lookIdx])) {
      lookIdx++;
    }
    // Exclude table functions: `FROM generate_series(...)` / `JOIN unnest(...)`
    if (maskedSql[lookIdx] === '(') {
      // Allow INSERT INTO tbl(col1, col2) VALUES ...
      const prefix = match[0].slice(0, match[0].length - rawIdent.length);
      if (!/\bINSERT\s+INTO\b/i.test(prefix)) {
        continue;
      }
    }

    const parsed = parseQualifiedIdentifier(rawIdent);
    if (!parsed) continue;
    if (parsed.parts.length === 1 && NON_TABLE_KEYWORDS.has(parsed.table.toLowerCase())) {
      continue;
    }
    refs.push(parsed);
  }

  return refs;
}

/**
 * Extracts explicit `.sql` file-path string literals from Python source text
 * (ignoring `#` comments). Plain table names without `.sql` are ignored.
 */
function extractPythonSqlPathLiterals(content: string): string[] {
  const paths: string[] = [];
  const len = content.length;
  let i = 0;

  while (i < len) {
    const ch = content[i];
    if (ch === '#') {
      while (i < len && content[i] !== '\n' && content[i] !== '\r') i++;
      continue;
    }

    if (ch === "'" || ch === '"') {
      const triple = content.slice(i, i + 3) === ch.repeat(3);
      const delimLen = triple ? 3 : 1;
      const delim = ch.repeat(delimLen);
      i += delimLen;
      let val = '';
      while (i < len) {
        if (content[i] === '\\' && i + 1 < len) {
          val += content[i + 1];
          i += 2;
          continue;
        }
        if (content.slice(i, i + delimLen) === delim) {
          i += delimLen;
          break;
        }
        if (!triple && (content[i] === '\n' || content[i] === '\r')) {
          break;
        }
        val += content[i];
        i++;
      }

      const cleaned = val.trim().replace(/\\/g, '/').replace(/^\.\//, '');
      // Must explicitly look like a `.sql` file path (not a multi-word SQL query string)
      if (cleaned.toLowerCase().endsWith('.sql') && !/\s/.test(cleaned)) {
        paths.push(cleaned);
      }
      continue;
    }

    i++;
  }

  return paths;
}

/**
 * Populates local SQL / dbt dependency edges (`dbt-ref` and `sql-lineage`)
 * into the provided dependency graph with strict abstention on ambiguity.
 */
export function resolveSqlGraphEdges(
  files: ValidatedFile[],
  normalizedToOriginal: Map<string, string>,
  fileSet: Set<string>,
  graph: LocalDependencyGraph
): void {
  // Sort deterministically so reversed input order produces identical graph edges
  const sortedFiles = [...files].sort((a, b) => {
    const na = a.relativePath.replace(/\\/g, '/');
    const nb = b.relativePath.replace(/\\/g, '/');
    if (na < nb) return -1;
    if (na > nb) return 1;
    return 0;
  });

  // 1. Index `.sql` files by lowercase model stem for dbt `ref('model')`
  const sqlFiles: Array<{ file: ValidatedFile; normPath: string; origPath: string }> = [];
  const modelsByStem = new Map<string, Array<{ normPath: string; origPath: string }>>();
  const yamlSources = new Map<string, Set<string>>();

  for (const file of sortedFiles) {
    const normPath = file.relativePath.replace(/\\/g, '/');
    const origPath = normalizedToOriginal.get(normPath) || file.relativePath;
    const ext = path.posix.extname(normPath).toLowerCase();

    if (SQL_EXTENSIONS.has(ext)) {
      sqlFiles.push({ file, normPath, origPath });
      const stem = path.posix.basename(normPath, ext).toLowerCase();
      let list = modelsByStem.get(stem);
      if (!list) {
        list = [];
        modelsByStem.set(stem, list);
      }
      list.push({ normPath, origPath });
    } else if (YAML_EXTENSIONS.has(ext)) {
      const defs = parseDbtYamlSources(file.content);
      for (const def of defs) {
        const key = `${def.source.toLowerCase()}\0${def.table.toLowerCase()}`;
        let set = yamlSources.get(key);
        if (!set) {
          set = new Set();
          yamlSources.set(key, set);
        }
        set.add(origPath);
      }
    }
  }

  // 2. First pass over SQL files: Jinja extraction, comment/string stripping, object registry
  interface PreparedSqlFile {
    file: ValidatedFile;
    normPath: string;
    origPath: string;
    jinja: DbtRefExtraction;
    strippedSql: string;
    cteNames: Set<string>;
    tempNames: Set<string>;
  }

  const preparedSql: PreparedSqlFile[] = [];
  const registryByTable = new Map<string, Map<string, SqlObjectEntry>>();
  const registryBySchemaTable = new Map<string, Set<string>>();
  const allTempNamesAcrossRepo = new Set<string>();

  for (const entry of sqlFiles) {
    const jinja = extractJinjaAndStrip(entry.file.content);
    const strippedSql = stripSqlCommentsAndStrings(jinja.strippedSql);
    const cteNames = extractCteNames(strippedSql);
    const created = extractCreatedObjects(strippedSql);

    for (const tempName of created.tempNames) {
      allTempNamesAcrossRepo.add(tempName);
    }

    for (const obj of created.permanent) {
      const tableLower = obj.table.toLowerCase();
      const schemaLower = obj.schema ? obj.schema.toLowerCase() : null;

      let byPath = registryByTable.get(tableLower);
      if (!byPath) {
        byPath = new Map();
        registryByTable.set(tableLower, byPath);
      }
      // Keep the defining file entry (preserve explicit schema if present)
      if (!byPath.has(entry.origPath) || (schemaLower && !byPath.get(entry.origPath)!.schemaLower)) {
        byPath.set(entry.origPath, {
          origPath: entry.origPath,
          normPath: entry.normPath,
          schemaLower,
          tableLower,
        });
      }

      if (schemaLower) {
        const stKey = `${schemaLower}\0${tableLower}`;
        let set = registryBySchemaTable.get(stKey);
        if (!set) {
          set = new Set();
          registryBySchemaTable.set(stKey, set);
        }
        set.add(entry.origPath);
      }
    }

    preparedSql.push({
      ...entry,
      jinja,
      strippedSql,
      cteNames,
      tempNames: created.tempNames,
    });
  }

  // 3. Emit dbt-ref and sql-lineage edges from each SQL file
  for (const item of preparedSql) {
    // 3a. dbt ref('model')
    for (const refName of item.jinja.refs) {
      const candidates = modelsByStem.get(refName.toLowerCase());
      if (candidates && candidates.length === 1 && candidates[0].normPath !== item.normPath) {
        addSqlGraphEdge(graph, item.origPath, candidates[0].origPath, 'dbt-ref');
      }
    }

    // 3b. dbt source('src', 'tbl')
    for (const src of item.jinja.sources) {
      const key = `${src.source.toLowerCase()}\0${src.table.toLowerCase()}`;
      const defs = yamlSources.get(key);
      if (defs && defs.size === 1) {
        const targetOrig = Array.from(defs)[0];
        if (targetOrig !== item.origPath) {
          addSqlGraphEdge(graph, item.origPath, targetOrig, 'dbt-ref');
        }
      }
    }

    // 3c. SQL object references
    const tableRefs = extractTableReferences(item.strippedSql);
    for (const ref of tableRefs) {
      const tableLower = ref.table.toLowerCase();
      const schemaLower = ref.schema ? ref.schema.toLowerCase() : null;

      // Unqualified references shadowed by CTE or local temp table produce no edge
      if (!schemaLower && (item.cteNames.has(tableLower) || item.tempNames.has(tableLower))) {
        continue;
      }

      // 1) Schema-qualified lookup first when both reference and registry carry schema
      if (schemaLower) {
        const stKey = `${schemaLower}\0${tableLower}`;
        const schemaHits = registryBySchemaTable.get(stKey);
        if (schemaHits) {
          if (schemaHits.size === 1) {
            const targetOrig = Array.from(schemaHits)[0];
            if (targetOrig !== item.origPath) {
              addSqlGraphEdge(graph, item.origPath, targetOrig, 'sql-lineage');
            }
          }
          // If schemaHits.size > 1: ambiguous -> abstain
          continue;
        }
      }

      // 2) Final-component lookup (unique in repo, respecting schema compatibility)
      const byPath = registryByTable.get(tableLower);
      if (!byPath || byPath.size !== 1) {
        // Missing or duplicate across different files -> abstain
        continue;
      }

      const [targetOrig, entry] = byPath.entries().next().value!;
      if (targetOrig === item.origPath) {
        continue;
      }
      // If both sides specify explicit schemas and they differ, abstain
      if (schemaLower && entry.schemaLower && schemaLower !== entry.schemaLower) {
        continue;
      }
      addSqlGraphEdge(graph, item.origPath, targetOrig, 'sql-lineage');
    }
  }

  // Silence unused tracking warning while preserving local-only temp table isolation
  void allTempNamesAcrossRepo;

  // 4. Python -> SQL edges (explicit `.sql` file-path string references only)
  const sqlNormPaths = sqlFiles.map(s => s.normPath);
  for (const file of sortedFiles) {
    const normPy = file.relativePath.replace(/\\/g, '/');
    const ext = path.posix.extname(normPy).toLowerCase();
    if (!PYTHON_EXTENSIONS.has(ext)) {
      continue;
    }
    const pyOrig = normalizedToOriginal.get(normPy) || file.relativePath;
    const pyDir = path.posix.dirname(normPy);
    const sqlLiterals = extractPythonSqlPathLiterals(file.content);

    for (const rawLit of sqlLiterals) {
      const litLower = rawLit.toLowerCase();

      // Exact repo-root match
      const exactHit = sqlNormPaths.find(p => p.toLowerCase() === litLower);
      if (exactHit && fileSet.has(exactHit)) {
        const targetOrig = normalizedToOriginal.get(exactHit) || exactHit;
        addGraphEdge(graph, pyOrig, targetOrig, 'sql-lineage');
        continue;
      }

      // Relative to Python file's directory
      const relCand = path.posix.normalize(path.posix.join(pyDir, rawLit)).toLowerCase();
      const relHit = sqlNormPaths.find(p => p.toLowerCase() === relCand);
      if (relHit && fileSet.has(relHit)) {
        const targetOrig = normalizedToOriginal.get(relHit) || relHit;
        addGraphEdge(graph, pyOrig, targetOrig, 'sql-lineage');
        continue;
      }

      // Unique suffix match (e.g. `queries/orders.sql` or `orders.sql`)
      const suffixMatches = sqlNormPaths.filter(p => {
        const pl = p.toLowerCase();
        return pl === litLower || pl.endsWith(`/${litLower}`);
      });
      if (suffixMatches.length === 1) {
        const targetOrig = normalizedToOriginal.get(suffixMatches[0]) || suffixMatches[0];
        addGraphEdge(graph, pyOrig, targetOrig, 'sql-lineage');
      }
    }
  }
}
