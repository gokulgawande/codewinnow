import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ValidatedFile } from '../types.js';
import { getFiles } from '../file-utils.js';
import {
  buildLocalDependencyGraph,
  makeEdgeKey,
  parsePythonImports,
  stripPythonCommentsAndStrings,
} from './index.js';
import { discoverPythonRoots } from './python-resolver.js';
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

describe('Python Resolver — Reliability Slice 1 Regressions', () => {
  it('prunes .venv, venv, __pycache__, caches, *.egg-info, .tox, .nox, and htmlcov at any depth and supports negation', async () => {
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
        '.tox/py312/lib/site-packages/toxmod.py',
        'packages/api/.nox/test/lib/noxmod.py',
        'htmlcov/index.py',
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

      // Explicit user negations re-include both .venv and venv when requested
      const reincludedDotVenv = await getFiles(tmp, ['!**/.venv/**']);
      expect(reincludedDotVenv.map(f => f.relativePath).sort()).toEqual([
        '.venv/lib/site-packages/pkg.py',
        'packages/api/.venv/lib/dep.py',
        'src/my_pkg/app.py',
      ]);

      const reincludedVenv = await getFiles(tmp, ['!**/venv/**']);
      expect(reincludedVenv.map(f => f.relativePath).sort()).toEqual([
        'src/my_pkg/app.py',
        'venv/lib/other.py',
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('excludes .venv copies during scanning so project imports resolve cleanly', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-py-venv-scan-'));
    try {
      fs.mkdirSync(path.join(tmp, 'src/app'), { recursive: true });
      fs.mkdirSync(path.join(tmp, '.venv/lib/python3.12/site-packages/app'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'src/app/models.py'), 'class User:\n    pass\n');
      fs.writeFileSync(path.join(tmp, 'src/app/main.py'), 'from app.models import User\n');
      fs.writeFileSync(path.join(tmp, '.venv/lib/python3.12/site-packages/app/models.py'), 'class User:\n    pass\n');

      const files = await getFiles(tmp);
      expect(files.some(f => f.relativePath.startsWith('.venv/'))).toBe(false);
      const graph = buildLocalDependencyGraph(files);
      expect(Array.from(graph.imports.get('src/app/main.py')!)).toEqual(['src/app/models.py']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('discovers nested src/, constrained descriptor roots, and hybrid flat+src layouts while skipping non-production trees', () => {
    const fileSet = new Set([
      'packages/api/pyproject.toml',
      'packages/api/src/api/models.py',
      'packages/api/src/api/main.PY',
      'packages/worker/pyproject.toml',
      'packages/worker/worker/__init__.py',
      'packages/worker/worker/jobs.py',
      'packages/hybrid/pyproject.toml',
      'packages/hybrid/flat_helper.py',
      'packages/hybrid/src/hybrid/core.py',
      'lib/pyproject.toml',
      'lib/src/libpkg/mod.py',
      'tools/pyproject.toml', // tooling-only config: no .py or <pkg>/__init__.py -> NOT a root
      'backend/SRC/svc/handler.py', // case-insensitive src segment
      'tests/fixtures/sample/src/fake.py',
      'tests/fixtures/sample/pyproject.toml',
      'examples/demo/src/demo/app.py',
      'fixtures/alt/src/alt/mod.py',
      'vendor/third/src/third/lib.py',
      'third_party/ext/src/ext/mod.py',
    ]);
    expect(discoverPythonRoots(fileSet)).toEqual([
      '',
      'backend/SRC',
      'lib/src',
      'packages/api/src',
      'packages/hybrid',
      'packages/hybrid/src',
      'packages/worker',
    ]);

    const files: ValidatedFile[] = [
      makePyFile('packages/api/pyproject.toml', '[project]\nname = "api"\n'),
      makePyFile('packages/api/src/api/models.py', 'class User:\n    pass\n'),
      // Uppercase .PY triggers root discovery AND resolves its own import
      makePyFile('packages/api/src/api/main.PY', 'from api.models import User\n'),
      makePyFile('packages/api/tests/test_main.py', 'from api.models import User\n'),
      makePyFile('packages/worker/pyproject.toml', '[project]\nname = "worker"\n'),
      makePyFile('packages/worker/worker/__init__.py', ''),
      // Documented cross-package layout heuristic: unique target in another discovered package root
      makePyFile('packages/worker/worker/jobs.py', 'from api.models import User\n'),
      makePyFile('packages/worker/worker/runner.py', 'from worker.jobs import User\n'),
      // Hybrid flat+src resolves both layouts inside same package
      makePyFile('packages/hybrid/pyproject.toml', ''),
      makePyFile('packages/hybrid/flat_helper.py', 'H = 1\n'),
      makePyFile('packages/hybrid/src/hybrid/core.py', 'import flat_helper\n'),
    ];
    const graph = buildLocalDependencyGraph(files);
    expect(Array.from(graph.imports.get('packages/api/src/api/main.PY')!)).toEqual([
      'packages/api/src/api/models.py',
    ]);
    expect(Array.from(graph.imports.get('packages/api/tests/test_main.py')!)).toEqual([
      'packages/api/src/api/models.py',
    ]);
    expect(Array.from(graph.imports.get('packages/worker/worker/jobs.py')!)).toEqual([
      'packages/api/src/api/models.py',
    ]);
    expect(Array.from(graph.imports.get('packages/worker/worker/runner.py')!)).toEqual([
      'packages/worker/worker/__init__.py',
      'packages/worker/worker/jobs.py',
    ]);
    expect(Array.from(graph.imports.get('packages/hybrid/src/hybrid/core.py')!)).toEqual([
      'packages/hybrid/flat_helper.py',
    ]);
    expect(
      graph.edgeKinds?.get(makeEdgeKey('packages/api/src/api/main.PY', 'packages/api/src/api/models.py'))
    ).toBe('py-import');
  });

  it('resolves own-package collisions locally while abstaining for neutral cross-package importers', () => {
    const files: ValidatedFile[] = [
      makePyFile('packages/a/src/shared/util.py', 'X = 1\n'),
      makePyFile('packages/b/src/shared/util.py', 'X = 2\n'),
      makePyFile('packages/a/src/app.py', 'import shared.util\n'),
      makePyFile('packages/a/tests/test_app.py', 'import shared.util\n'),
      makePyFile('packages/c/src/neutral.py', 'import shared.util\n'),
    ];
    const graph = buildLocalDependencyGraph(files);
    // Locality: packages/a importer prefers packages/a/src/shared/util.py over packages/b
    expect(Array.from(graph.imports.get('packages/a/src/app.py')!)).toEqual([
      'packages/a/src/shared/util.py',
    ]);
    expect(Array.from(graph.imports.get('packages/a/tests/test_app.py')!)).toEqual([
      'packages/a/src/shared/util.py',
    ]);
    // Neutral 3rd package with two equally-remote matches still abstains
    expect(graph.imports.get('packages/c/src/neutral.py')?.size).toBe(0);
  });

  it('prevents unrelated examples/fixtures/vendor/nested-package trees from deleting root edges', () => {
    const files: ValidatedFile[] = [
      makePyFile('app.py', 'import shared.util\n'),
      makePyFile('shared/util.py', 'REAL = True\n'),
      makePyFile('examples/demo/src/shared/util.py', 'EXAMPLE = True\n'),
      makePyFile('fixtures/sample/src/shared/util.py', 'FIXTURE = True\n'),
      makePyFile('vendor/lib/src/shared/util.py', 'VENDOR = True\n'),
      makePyFile('third_party/ext/src/shared/util.py', 'THIRD_PARTY = True\n'),
      makePyFile('packages/other/src/shared/util.py', 'OTHER_PKG = True\n'),
    ];
    const graph = buildLocalDependencyGraph(files);
    expect(Array.from(graph.imports.get('app.py')!)).toEqual(['shared/util.py']);
  });

  it('normalizes ./ and duplicate // separators consistently during root discovery and resolution', () => {
    const fileSet = new Set(['./packages//api/src/api/models.py', 'packages/api//pyproject.toml']);
    expect(discoverPythonRoots(fileSet)).toEqual(['', 'packages/api/src']);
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

  it('tracks bracket and brace depth so semicolons inside [] or {} do not fabricate imports', () => {
    // Without bracketDepth/braceDepth, `; import fake_if_split_*` would split into a false import statement
    const src = [
      'X = {',
      '  "k": 1',
      '  ; import fake_if_split_in_brace',
      '}',
      'Y = [',
      '  foo',
      '  ; import fake_if_split_in_bracket',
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

  it('emits identical unsorted edge order across input permutations and Windows backslash paths', () => {
    const baseFiles: ValidatedFile[] = [
      makePyFile('packages/api/pyproject.toml', ''),
      makePyFile('packages/api/src/api/alpha.py', 'A = 1\n'),
      makePyFile('packages/api/src/api/zeta.py', 'Z = 2\n'),
      makePyFile('packages/api/src/api/entry.py', 'import api.zeta\nimport api.alpha\n'),
      makePyFile('packages/api/tests/test_entry.py', 'from api.entry import *\n'),
    ];
    const serializeRawOrder = (arr: ValidatedFile[]) => {
      const g = buildLocalDependencyGraph(arr);
      const rows: string[] = [];
      for (const [from, tos] of g.imports.entries()) {
        for (const to of tos) {
          rows.push(`${from.replace(/\\/g, '/')}->${to.replace(/\\/g, '/')}`);
        }
      }
      // Assert raw insertion order of entry's outgoing edges (not masked by sorting)
      return {
        entryOut: Array.from(g.imports.get('packages/api/src/api/entry.py') || []).map(p =>
          p.replace(/\\/g, '/')
        ),
        sortedAll: rows.sort(),
      };
    };
    const ref = serializeRawOrder(baseFiles);
    expect(ref.entryOut).toEqual([
      'packages/api/src/api/alpha.py',
      'packages/api/src/api/zeta.py',
    ]);
    const rev = serializeRawOrder([...baseFiles].reverse());
    expect(rev.entryOut).toEqual(ref.entryOut);
    expect(rev.sortedAll).toEqual(ref.sortedAll);

    const win = serializeRawOrder(
      baseFiles.map(f => ({ ...f, relativePath: f.relativePath.replace(/\//g, '\\') }))
    );
    expect(win.sortedAll).toEqual(ref.sortedAll);
  });

  it('scales cleanly across 300 monorepo Python roots via top-segment indexing', () => {
    const count = 300;
    const files: ValidatedFile[] = [];
    for (let i = 0; i < count; i++) {
      files.push(
        makePyFile(`packages/pkg_${i}/src/pkg${i}/models.py`, `class M${i}:\n    pass\n`),
        makePyFile(`packages/pkg_${i}/src/pkg${i}/app.py`, `from pkg${i}.models import M${i}\n`)
      );
    }
    const t0 = Date.now();
    const graph = buildLocalDependencyGraph(files);
    const elapsedMs = Date.now() - t0;

    expect(Array.from(graph.imports.get('packages/pkg_0/src/pkg0/app.py')!)).toEqual([
      'packages/pkg_0/src/pkg0/models.py',
    ]);
    expect(Array.from(graph.imports.get(`packages/pkg_${count - 1}/src/pkg${count - 1}/app.py`)!)).toEqual([
      `packages/pkg_${count - 1}/src/pkg${count - 1}/models.py`,
    ]);
    expect(elapsedMs).toBeLessThan(10000);
  });

  it('P-H4: emits parent __init__.py edges for clean relative, dotted, and absolute imports (click shapes)', () => {
    const files: ValidatedFile[] = [
      makePyFile('src/click/__init__.py', 'VERSION = "1.0"\n'),
      makePyFile('src/click/types.py', 'class ParamType:\n    pass\n'),
      makePyFile('src/click/_compat.py', 'PY = 3\n'),
      makePyFile('src/click/formatting.py', 'def wrap():\n    pass\n'),
      makePyFile('src/click/termui.py', 'def echo():\n    pass\n'),
      makePyFile('src/click/utils.py', 'def make_str():\n    pass\n'),
      makePyFile('src/click/core.py', 'from . import types\n'),
      makePyFile('src/click/testing.py', 'from . import _compat, formatting, termui, utils\n'),
      makePyFile('pkg/__init__.py', ''),
      makePyFile('pkg/sub.py', 'VALUE = 1\n'),
      makePyFile('caller_from.py', 'from pkg import sub\n'),
      makePyFile('caller_dotted.py', 'import pkg.sub\n'),
    ];

    const graph = buildLocalDependencyGraph(files);

    // Relative single-name and multi-name imports where every name resolves cleanly
    expect(Array.from(graph.imports.get('src/click/core.py')!).sort()).toEqual([
      'src/click/__init__.py',
      'src/click/types.py',
    ]);
    expect(Array.from(graph.imports.get('src/click/testing.py')!).sort()).toEqual([
      'src/click/__init__.py',
      'src/click/_compat.py',
      'src/click/formatting.py',
      'src/click/termui.py',
      'src/click/utils.py',
    ]);

    // Absolute `from pkg import sub` and `import pkg.sub`
    expect(Array.from(graph.imports.get('caller_from.py')!).sort()).toEqual([
      'pkg/__init__.py',
      'pkg/sub.py',
    ]);
    expect(Array.from(graph.imports.get('caller_dotted.py')!).sort()).toEqual([
      'pkg/__init__.py',
      'pkg/sub.py',
    ]);
  });

  it('P-H4: walks nested package __init__.py up to resolution root without crossing root boundary', () => {
    const srcRootFiles: ValidatedFile[] = [
      makePyFile('__init__.py', ''),
      makePyFile('src/__init__.py', ''),
      makePyFile('src/a/__init__.py', ''),
      makePyFile('src/a/b/__init__.py', ''),
      makePyFile('src/a/b/c.py', 'VAL = 1\n'),
      makePyFile('src/consumer_src.py', 'import a.b.c\n'),
      makePyFile('consumer_root.py', 'import src.a.b.c\n'),
    ];

    const graph = buildLocalDependencyGraph(srcRootFiles);
    // Resolved under `src` root: includes src/a and src/a/b, must NOT include src/__init__.py or root __init__.py
    expect(Array.from(graph.imports.get('src/consumer_src.py')!).sort()).toEqual([
      'src/a/__init__.py',
      'src/a/b/__init__.py',
      'src/a/b/c.py',
    ]);
    // Resolved under repo root: includes src, src/a, src/a/b, must NOT include repo root __init__.py
    expect(Array.from(graph.imports.get('consumer_root.py')!).sort()).toEqual([
      'src/__init__.py',
      'src/a/__init__.py',
      'src/a/b/__init__.py',
      'src/a/b/c.py',
    ]);
  });

  it('P-H4: emits no phantom __init__.py for namespace packages, keeps abstention, and is deterministic under reversed order', () => {
    const files: ValidatedFile[] = [
      makePyFile('ns_pkg/sub/mod.py', 'X = 1\n'),
      makePyFile('ns_caller.py', 'import ns_pkg.sub.mod\n'),
      makePyFile('pkg_a/__init__.py', ''),
      makePyFile('pkg_a/shared.py', 'A = 1\n'),
      makePyFile('src/pkg_a/__init__.py', ''),
      makePyFile('src/pkg_a/shared.py', 'B = 2\n'),
      makePyFile('other/ambig.py', 'import pkg_a.shared\n'),
    ];

    const fwd = buildLocalDependencyGraph(files);
    const rev = buildLocalDependencyGraph([...files].reverse());

    expect(Array.from(fwd.imports.get('ns_caller.py')!)).toEqual(['ns_pkg/sub/mod.py']);
    // Tied multi-root import abstains completely (no parent __init__.py leaked either)
    expect(fwd.imports.get('other/ambig.py')?.size ?? 0).toBe(0);

    expect(Array.from(fwd.imports.get('ns_caller.py')!)).toEqual(
      Array.from(rev.imports.get('ns_caller.py')!)
    );
  });
});
