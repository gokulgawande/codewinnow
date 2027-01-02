import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ValidatedFile } from '../types.js';
import { getFiles } from '../file-utils.js';
import {
  buildLocalDependencyGraph,
  discoverPythonRoots,
  makeEdgeKey,
  parsePythonImports,
  stripPythonCommentsAndStrings,
} from './index.js';
import { isTestFile } from '../selector.js';

function makePyFile(relativePath: string, content: string): ValidatedFile {
  return {
    relativePath,
    content,
    bytes: Buffer.byteLength(content, 'utf-8'),
    redacted: false,
    redactionsByRule: {},
  };
}

describe('Python Resolver — Reliability Regressions', () => {
  it('prunes .venv, venv, __pycache__, caches, and *.egg-info at root and nested paths (and supports negation)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-py-ignore-'));
    try {
      const ignoredPaths = [
        '.venv/lib/site-packages/pkg.py',
        'packages/api/.venv/lib/dep.py',
        'venv/lib/other.py',
        'src/__pycache__/app.cpython-312.pyc',
        'src/__pycache__/cached.py',
        '.pytest_cache/v/cache/stepwise.py',
        'packages/api/.mypy_cache/3.12/mod.py',
        '.ruff_cache/0.5/entry.py',
        'src/my_pkg.egg-info/PKG-INFO.py',
      ];
      for (const rel of ignoredPaths) {
        const full = path.join(tmp, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, 'x = 1\n');
      }
      fs.mkdirSync(path.join(tmp, 'src/my_pkg'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'src/my_pkg/app.py'), 'import os\n');

      const files = await getFiles(tmp);
      expect(files.map(f => f.relativePath)).toEqual(['src/my_pkg/app.py']);

      // Explicit user negation re-includes venv files when needed
      const reincluded = await getFiles(tmp, ['!**/venv/**']);
      expect(reincluded.map(f => f.relativePath).sort()).toEqual([
        'src/my_pkg/app.py',
        'venv/lib/other.py',
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('prevents virtualenv copies from causing ambiguous Python resolution', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-py-venv-ambig-'));
    try {
      fs.mkdirSync(path.join(tmp, 'src/app'), { recursive: true });
      fs.mkdirSync(path.join(tmp, '.venv/lib/python3.12/site-packages/app'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'src/app/models.py'), 'class User:\n    pass\n');
      fs.writeFileSync(path.join(tmp, 'src/app/main.py'), 'from app.models import User\n');
      fs.writeFileSync(path.join(tmp, '.venv/lib/python3.12/site-packages/app/models.py'), 'class User:\n    pass\n');

      const files = await getFiles(tmp);
      const graph = buildLocalDependencyGraph(files);
      expect(Array.from(graph.imports.get('src/app/main.py')!)).toEqual(['src/app/models.py']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('discovers nested src/ and descriptor-backed monorepo Python roots while skipping test fixtures', () => {
    const fileSet = new Set([
      'packages/api/pyproject.toml',
      'packages/api/src/api/models.py',
      'packages/api/src/api/main.PY',
      'packages/worker/pyproject.toml',
      'packages/worker/worker/jobs.py',
      'backend/src/svc/handler.py',
      'tests/fixtures/sample/src/fake.py',
      'tests/fixtures/sample/pyproject.toml',
    ]);
    expect(discoverPythonRoots(fileSet)).toEqual([
      '',
      'backend/src',
      'packages/api/src',
      'packages/worker',
    ]);

    const files: ValidatedFile[] = [
      makePyFile('packages/api/pyproject.toml', '[project]\nname = "api"\n'),
      makePyFile('packages/api/src/api/models.py', 'class User:\n    pass\n'),
      makePyFile('packages/api/src/api/main.py', 'from api.models import User\n'),
      makePyFile('packages/api/tests/test_main.py', 'from api.main import User\n'),
      makePyFile('packages/worker/pyproject.toml', '[project]\nname = "worker"\n'),
      makePyFile('packages/worker/worker/jobs.py', 'from api.models import User\n'),
      makePyFile('packages/worker/worker/runner.py', 'from worker.jobs import User\n'),
      makePyFile('tests/fixtures/sample/src/api/models.py', 'class Fake:\n    pass\n'),
    ];
    const graph = buildLocalDependencyGraph(files);
    expect(Array.from(graph.imports.get('packages/api/src/api/main.py')!)).toEqual([
      'packages/api/src/api/models.py',
    ]);
    expect(Array.from(graph.imports.get('packages/api/tests/test_main.py')!)).toEqual([
      'packages/api/src/api/main.py',
    ]);
    expect(Array.from(graph.imports.get('packages/worker/worker/jobs.py')!)).toEqual([
      'packages/api/src/api/models.py',
    ]);
    expect(Array.from(graph.imports.get('packages/worker/worker/runner.py')!)).toEqual([
      'packages/worker/worker/jobs.py',
    ]);
    expect(graph.edgeKinds?.get(makeEdgeKey('packages/api/src/api/main.py', 'packages/api/src/api/models.py'))).toBe('py-import');
  });

  it('abstains when distinct monorepo roots expose the same dotted module path', () => {
    const files: ValidatedFile[] = [
      makePyFile('packages/a/src/shared/util.py', 'X = 1\n'),
      makePyFile('packages/b/src/shared/util.py', 'X = 2\n'),
      makePyFile('packages/a/src/app.py', 'import shared.util\n'),
    ];
    const graph = buildLocalDependencyGraph(files);
    expect(graph.imports.get('packages/a/src/app.py')?.size).toBe(0);
  });

  it('prefers package __init__.py over sibling module .py per CPython import precedence', () => {
    const files: ValidatedFile[] = [
      makePyFile('pkg/__init__.py', 'KIND = "package"\n'),
      makePyFile('pkg.py', 'KIND = "module"\n'),
      makePyFile('app.py', 'import pkg\n'),
    ];
    const graph = buildLocalDependencyGraph(files);
    expect(Array.from(graph.imports.get('app.py')!)).toEqual(['pkg/__init__.py']);
  });

  it('handles bare CR line endings in comments, strings, and f-strings without swallowing subsequent imports', () => {
    const src = [
      '# import fake_comment',
      'import real_after_comment',
      's = "unclosed\rimport real_after_string',
      'f = f"hello {x}\rimport real_after_fstring',
      't = """multi\rimport fake_triple\r"""\rimport real_after_triple',
    ].join('\r');

    expect(stripPythonCommentsAndStrings(src)).not.toContain('fake_comment');
    expect(stripPythonCommentsAndStrings(src)).not.toContain('fake_triple');
    expect(parsePythonImports(src).map(r => r.module)).toEqual([
      'real_after_comment',
      'real_after_string',
      'real_after_fstring',
      'real_after_triple',
    ]);
  });

  it('tracks bracket and brace depth when joining lines and splitting semicolons', () => {
    const src = [
      'MAPPING = {',
      '  "k": 1;  # fake; import fake_in_brace',
      '}',
      'ITEMS = [',
      '  1,',
      '  2',
      ']; import real_after_bracket',
      'import real_a; import real_b',
    ].join('\n');
    expect(parsePythonImports(src).map(r => r.module)).toEqual([
      'real_after_bracket',
      'real_a',
      'real_b',
    ]);
  });

  it('classifies conftest.py as a Python test file at root and nested paths', () => {
    expect(isTestFile('conftest.py')).toBe(true);
    expect(isTestFile('packages/api/conftest.py')).toBe(true);
    expect(isTestFile('tests/conftest.py')).toBe(true);
    expect(isTestFile('src/conftest_helper.py')).toBe(false);
    expect(isTestFile('src/app.py')).toBe(false);
  });

  it('is deterministic across input permutations and Windows backslash paths', () => {
    const baseFiles: ValidatedFile[] = [
      makePyFile('packages/api/pyproject.toml', ''),
      makePyFile('packages/api/src/api/core.py', 'def run():\n    return 1\n'),
      makePyFile('packages/api/src/api/entry.py', 'from api.core import run\n'),
      makePyFile('packages/api/tests/test_entry.py', 'from api.entry import run\n'),
    ];
    const serialize = (arr: ValidatedFile[]) => {
      const g = buildLocalDependencyGraph(arr);
      const edges: string[] = [];
      for (const [from, tos] of g.imports.entries()) {
        for (const to of tos) {
          edges.push(`${from.replace(/\\/g, '/')}->${to.replace(/\\/g, '/')}`);
        }
      }
      return edges.sort();
    };
    const ref = serialize(baseFiles);
    expect(serialize([...baseFiles].reverse())).toEqual(ref);
    expect(serialize(baseFiles.map(f => ({ ...f, relativePath: f.relativePath.replace(/\//g, '\\') })))).toEqual(ref);
  });
});
