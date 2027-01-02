import { describe, it, expect } from 'vitest';
import { ValidatedFile } from '../types.js';
import { buildLocalDependencyGraph } from './index.js';

function makeFile(relativePath: string, content: string): ValidatedFile {
  return {
    relativePath,
    content,
    bytes: Buffer.byteLength(content, 'utf-8'),
    redacted: false,
  };
}

describe('TS/JS Dependency Resolver (DEF-TS-COMMENTS)', () => {
  it('ignores import-like text in JSDoc, block, and line comments (hono handler regression shape)', () => {
    const files = [
      makeFile('adapters/aws-lambda/src/index.ts', 'export const handle = () => {};\n'),
      makeFile(
        'adapters/aws-lambda/src/handler.ts',
        [
          '/**',
          ' * Example usage:',
          ' * ```ts',
          " * import { handle } from './index'",
          ' * ```',
          ' * Or with alias:',
          " * import { handle as h } from './index'",
          ' */',
          "// import { handle } from './index'",
          "/* export { handle } from './index' */",
          'export const lambdaHandler = () => true;',
        ].join('\n')
      ),
    ];

    const graph = buildLocalDependencyGraph(files);
    expect(Array.from(graph.imports.get('adapters/aws-lambda/src/handler.ts')!)).toEqual([]);
  });

  it('ignores import/export/require text inside string, template, and regex literals', () => {
    const files = [
      makeFile('src/a.ts', 'export const a = 1;\n'),
      makeFile('src/b.ts', 'export const b = 2;\n'),
      makeFile('src/c.ts', 'export const c = 3;\n'),
      makeFile('src/d.ts', 'export const d = 4;\n'),
      makeFile(
        'src/entry.ts',
        [
          'const s1 = "import { a } from \'./a\'";',
          "const s2 = 'export * from \"./b\"';",
          "const t1 = `require('./c')`;",
          'const t2 = `',
          "  import { d } from './d'",
          '`;',
          "const r1 = /import { a } from '\\.\\/a'/g;",
          "const r2 = /require\\('\\.\\/b'\\)/;",
          'export const ok = [s1, s2, t1, t2, r1, r2];',
        ].join('\n')
      ),
    ];

    const graph = buildLocalDependencyGraph(files);
    expect(Array.from(graph.imports.get('src/entry.ts')!)).toEqual([]);
  });

  it('resolves real static imports, export-from, dynamic import, require, index files, and all supported extensions', () => {
    const files = [
      makeFile('src/named.ts', 'export const named = 1;\n'),
      makeFile('src/comp.tsx', 'export const Comp = () => null;\n'),
      makeFile('src/legacy.js', 'export const legacy = 2;\n'),
      makeFile('src/widget.jsx', 'export const Widget = () => null;\n'),
      makeFile('src/mod.mjs', 'export const m = 3;\n'),
      makeFile('src/cjsmod.cjs', 'module.exports = { c: 4 };\n'),
      makeFile('src/data.json', '{"k":"v"}\n'),
      makeFile('src/side.ts', 'console.log("init");\n'),
      makeFile('src/dyn.ts', 'export const dyn = 5;\n'),
      makeFile('src/tpl.ts', 'export const tpl = 6;\n'),
      makeFile('src/barrel/index.ts', 'export const b = 7;\n'),
      makeFile('src/reexport.ts', 'export const r = 8;\n'),
      makeFile('src/typeonly.ts', 'export type T = { id: string };\n'),
      makeFile(
        'src/app.ts',
        [
          "import { /* fake from './nope' */ named } from './named';",
          "import { Comp } from './comp';",
          "import { legacy } from './legacy.js';",
          "import { Widget } from './widget';",
          "import { m } from './mod.mjs';",
          "import type { T } from './typeonly';",
          "import './side';",
          "export { r } from './reexport';",
          "export * from './barrel';",
          "const c = require('./cjsmod.cjs');",
          "const d = require('./data.json');",
          "const loadDyn = () => import('./dyn');",
          'const loadTpl = () => import(`./tpl`);',
          'export const vals = { named, Comp, legacy, Widget, m, c, d, loadDyn, loadTpl };',
          'export type { T };',
        ].join('\n')
      ),
    ];

    const graph = buildLocalDependencyGraph(files);
    expect(Array.from(graph.imports.get('src/app.ts')!).sort()).toEqual([
      'src/barrel/index.ts',
      'src/cjsmod.cjs',
      'src/comp.tsx',
      'src/data.json',
      'src/dyn.ts',
      'src/legacy.js',
      'src/mod.mjs',
      'src/named.ts',
      'src/reexport.ts',
      'src/side.ts',
      'src/tpl.ts',
      'src/typeonly.ts',
      'src/widget.jsx',
    ]);
  });

  it('handles adversarial lexing (nested template expressions, division vs regex, property access, unterminated literals)', () => {
    const files = [
      makeFile('src/real.ts', 'export const real = 1;\n'),
      makeFile('src/fake.ts', 'export const fake = 2;\n'),
      makeFile('src/nested.ts', 'export const nested = 3;\n'),
      makeFile(
        'src/adv.ts',
        [
          'const ratio = 10 / 2; const other = 20 / 4;',
          "const url = 'https://example.com//import';",
          "const fakeInTpl = `before ${`inner import('./fake')`} import('./fake') after`;",
          "const realInTpl = `prefix ${import('./nested')} suffix`;",
          "const methodCall = obj.require('./fake');",
          "const dynWithInterp = (name: string) => import(`./${name}`);",
          "import { real } from './real';",
          'export const out = { ratio, other, url, fakeInTpl, realInTpl, methodCall, dynWithInterp, real };',
          '/* unterminated block comment at EOF',
          "import { fake } from './fake';",
        ].join('\n')
      ),
    ];

    const graph = buildLocalDependencyGraph(files);
    expect(Array.from(graph.imports.get('src/adv.ts')!).sort()).toEqual([
      'src/nested.ts',
      'src/real.ts',
    ]);
  });

  it('is deterministic under reversed input file order', () => {
    const files = [
      makeFile('src/a.ts', "import { b } from './b';\nexport const a = b;\n"),
      makeFile('src/b.ts', "export { c } from './c';\nexport const b = 1;\n"),
      makeFile('src/c.ts', "/** import { a } from './a' */\nexport const c = 2;\n"),
    ];

    const fwd = buildLocalDependencyGraph(files);
    const rev = buildLocalDependencyGraph([...files].reverse());

    const normalizeGraph = (g: ReturnType<typeof buildLocalDependencyGraph>) => ({
      imports: Array.from(g.imports.entries())
        .map(([k, v]) => [k, Array.from(v).sort()] as const)
        .sort(([a], [b]) => a.localeCompare(b)),
      importedBy: Array.from(g.importedBy.entries())
        .map(([k, v]) => [k, Array.from(v).sort()] as const)
        .sort(([a], [b]) => a.localeCompare(b)),
      edgeKinds: Array.from(g.edgeKinds?.entries() ?? []).sort(([a], [b]) => a.localeCompare(b)),
    });

    expect(normalizeGraph(fwd)).toEqual(normalizeGraph(rev));
    expect(Array.from(fwd.edgeKinds?.values() ?? [])).toEqual(['ts-relative', 'ts-relative']);
  });
});
