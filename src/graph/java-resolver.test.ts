import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ValidatedFile } from '../types.js';
import { getFiles } from '../file-utils.js';
import {
  buildLocalDependencyGraph,
  discoverJavaSourceRoots,
  isJavaTestFile,
  makeEdgeKey,
  parseJavaCompilationUnit,
  resolveJavaGraphWithDiagnostics,
  stripJavaCommentsAndLiterals,
} from './index.js';
import {
  isTestFile,
  resolveJavaGraphWithDiagnostics as resolveJavaGraphWithDiagnosticsFromEntry,
  selectTaskFiles,
} from '../selector.js';

function makeJavaFile(relativePath: string, content: string): ValidatedFile {
  return {
    relativePath,
    content,
    bytes: Buffer.byteLength(content, 'utf-8'),
    redacted: false,
    redactionsByRule: {},
  };
}

function runJavaWithDiagnostics(files: ValidatedFile[]) {
  const normalizedToOriginal = new Map<string, string>();
  for (const f of files) {
    normalizedToOriginal.set(f.relativePath.replace(/\\/g, '/'), f.relativePath);
  }
  const fileSet = new Set(normalizedToOriginal.keys());
  const graph = {
    imports: new Map<string, Set<string>>(files.map(f => [f.relativePath, new Set()])),
    importedBy: new Map<string, Set<string>>(files.map(f => [f.relativePath, new Set()])),
    edgeKinds: new Map(),
  };
  const res = resolveJavaGraphWithDiagnostics(files, normalizedToOriginal, fileSet, graph);
  return { graph, diagnostics: res.diagnostics };
}

describe('Java Resolver — Lexer & Source Parsing', () => {
  it('preserves exact source length and line/column spans across comments, Javadoc, strings, chars, and text blocks', () => {
    const src = [
      'package com.acme.demo;',
      '// import com.acme.FakeLine;',
      '/*/',
      '  import com.acme.FakeBlockSlash;',
      '*/',
      '/** @see com.acme.FakeJavadoc */',
      'import com.acme.RealAfterComments;',
      'public class Demo {',
      '  char q = \'\\\'\';',
      '  char bs = \'\\\\\';',
      '  String s = "import com.acme.FakeStr; \\" \\\\";',
      '  String tb = """',
      '    import com.acme.FakeTextBlock;',
      '    \\"\\"\\" still inside \\\\',
      '    """;',
      '}',
    ].join('\n');

    const scan = stripJavaCommentsAndLiterals(src);
    expect(scan.stripped.length).toBe(src.length);
    expect(scan.hadUnterminatedConstruct).toBe(false);

    const unit = parseJavaCompilationUnit('src/main/java/com/acme/demo/Demo.java', src);
    expect(unit.packageDecl?.name).toBe('com.acme.demo');
    expect(unit.packageDecl?.span.line).toBe(1);
    expect(unit.packageDecl?.span.column).toBe(1);
    expect(unit.imports.map(i => i.rawTarget)).toEqual(['com.acme.RealAfterComments']);
    expect(unit.imports[0].span.line).toBe(7);
    expect(unit.imports[0].span.column).toBe(1);
    expect(unit.types.map(t => `${t.kind}:${t.typePath}`)).toEqual(['class:Demo']);
  });

  it('handles backslash parity in strings and text blocks and non-text-block triple quotes (JLS §3.10.6)', () => {
    const src = [
      'package com.acme;',
      'import com.acme.KeepOne;',
      'class Esc {',
      '  String a = "ends with escaped backslash \\\\"; String b = "import com.acme.Fake1;";',
      '  String emptyPlus = ""+"import com.acme.Fake2;";',
      '  String tb1 = """   \t\r\n',
      '    import com.acme.FakeTb;\r\n',
      '    \\\\""";',
      '  String notTb = """";',
      '}',
    ].join('\n');
    const scan = stripJavaCommentsAndLiterals(src);
    expect(scan.stripped.length).toBe(src.length);
    expect(scan.hadUnterminatedConstruct).toBe(false);
    const unit = parseJavaCompilationUnit('src/main/java/com/acme/Esc.java', src);
    expect(unit.imports.map(i => i.rawTarget)).toEqual(['com.acme.KeepOne']);
  });

  it('fails closed on unterminated block comment, text block, and single-line string literal without throwing', () => {
    const unclosedBlock = 'package p;\n/* unclosed\nimport p.Fake;';
    const u1 = parseJavaCompilationUnit('p/A.java', unclosedBlock);
    expect(u1.hadUnterminatedConstruct).toBe(true);
    expect(u1.imports).toEqual([]);

    const unclosedTb = 'package p;\nclass A { String s = """\nimport p.Fake;\n';
    const u2 = parseJavaCompilationUnit('p/B.java', unclosedTb);
    expect(u2.hadUnterminatedConstruct).toBe(true);
    expect(u2.imports).toEqual([]);

    const unclosedStr = 'package p;\nclass A { String s = "oops\n}\n';
    const scan3 = stripJavaCommentsAndLiterals(unclosedStr);
    expect(scan3.hadUnterminatedConstruct).toBe(true);
    expect(scan3.stripped.length).toBe(unclosedStr.length);
    expect(scan3.stripped).toContain('}');
  });

  it('parses multiline package/import, static imports, package-info annotations, module-info, and ignores import module', () => {
    const src = [
      'package com . acme . billing ;',
      'import static',
      '  com.acme.util.MoneyUtil . roundHalfEven ;',
      'import static com.acme.util.Flags.*;',
      'import com.acme.model.*;',
      'import module java.base;',
      'import com.acme.billing.Service;',
      'import com.acme.billing.Service;', // duplicate deduped
      'public class Main {}',
    ].join('\n');

    const unit = parseJavaCompilationUnit('src/main/java/com/acme/billing/Main.java', src);
    expect(unit.packageDecl?.name).toBe('com.acme.billing');
    expect(unit.imports).toHaveLength(4);
    expect(unit.imports[0]).toMatchObject({ isStatic: true, isWildcard: false, rawTarget: 'com.acme.util.MoneyUtil.roundHalfEven' });
    expect(unit.imports[1]).toMatchObject({ isStatic: true, isWildcard: true, rawTarget: 'com.acme.util.Flags' });
    expect(unit.imports[2]).toMatchObject({ isStatic: false, isWildcard: true, rawTarget: 'com.acme.model' });
    expect(unit.imports[3]).toMatchObject({ isStatic: false, isWildcard: false, rawTarget: 'com.acme.billing.Service' });

    const pkgInfo = parseJavaCompilationUnit(
      'src/main/java/com/acme/package-info.java',
      '@Deprecated\n@SuppressWarnings({"all"})\npackage com.acme;\n'
    );
    expect(pkgInfo.isPackageInfo).toBe(true);
    expect(pkgInfo.packageDecl?.name).toBe('com.acme');

    const modInfo = parseJavaCompilationUnit(
      'src/main/java/module-info.java',
      'module com.acme.core { requires java.sql; exports com.acme; }'
    );
    expect(modInfo.isModuleInfo).toBe(true);
    expect(modInfo.types).toEqual([]);
  });

  it('extracts top-level, package-private, nested, record, enum, and @interface types while ignoring false contexts', () => {
    const src = [
      'package com.acme.types;',
      '@Deprecated',
      '@MyAnno(values = { "a", "b" })',
      'public class Outer<T extends Comparable<T>> {',
      '  public static record Point(int x, int y) implements Serializable {',
      '    public Point { if (x < 0) { throw new IllegalArgumentException(); } }',
      '  }',
      '  public enum Status {',
      '    PAID { @Override public String toString() { return "paid"; } },',
      '    PENDING;',
      '    static class NestedInEnum {}',
      '  }',
      '  @Retention(RUNTIME)',
      '  public @interface Marker {}',
      '  void method(int record) {',
      '    Class<?> c = Outer.class;',
      '    class LocalOnly {}',
      '    Runnable r = () -> { class InsideLambda {} };',
      '    Object anon = new Object() { class InsideAnon {} };',
      '    int[] arr = { 1, 2, 3 };',
      '    int z = record;',
      '  }',
      '  void record(int x) {}',
      '}',
      'class PackagePrivateHelper {}',
    ].join('\n');

    const unit = parseJavaCompilationUnit('src/main/java/com/acme/types/Outer.java', src);
    const extracted = unit.types.map(t => `${t.kind}:${t.typePath}:${t.isTopLevel}`);
    expect(extracted).toEqual([
      'class:Outer:true',
      'record:Outer.Point:false',
      'enum:Outer.Status:false',
      'class:Outer.Status.NestedInEnum:false',
      '@interface:Outer.Marker:false',
      'class:PackagePrivateHelper:true',
    ]);
  });
});

describe('Java Resolver — Resolution, Ambiguity, Visibility & Source Roots', () => {
  it('enforces explicit, static, static-wildcard, and collective package-wildcard import policies', () => {
    const files: ValidatedFile[] = [
      makeJavaFile('src/main/java/com/acme/app/App.java', [
        'package com.acme.app;',
        'import com.acme.explicit.UnusedExplicit;',
        'import static com.acme.util.UnusedStatic.helper;',
        'import static com.acme.util.UnusedStaticWild.*;',
        'import com.acme.model.*;',
        'import com.acme.status.*;',
        'import com.acme.shadow.*;',
        'import com.acme.win.Shadowed;',
        'import java.util.List;',
        'import org.slf4j.Logger;',
        'public class App {',
        '  Order order;',        // uniquely resolved from com.acme.model.*
        '  Status status;',      // AMBIGUOUS across model.* and status.* -> 0 edges!
        '  Shadowed sh;',        // shadowed by explicit import com.acme.win.Shadowed!
        '}',
      ].join('\n')),
      makeJavaFile('src/main/java/com/acme/explicit/UnusedExplicit.java', 'package com.acme.explicit; public class UnusedExplicit {}'),
      makeJavaFile('src/main/java/com/acme/util/UnusedStatic.java', 'package com.acme.util; public class UnusedStatic { public static void helper() {} }'),
      makeJavaFile('src/main/java/com/acme/util/UnusedStaticWild.java', 'package com.acme.util; public class UnusedStaticWild { public static final int X = 1; }'),
      makeJavaFile('src/main/java/com/acme/model/Order.java', 'package com.acme.model; public class Order {}'),
      makeJavaFile('src/main/java/com/acme/model/Invoice.java', 'package com.acme.model; public class Invoice {}'),
      makeJavaFile('src/main/java/com/acme/model/Status.java', 'package com.acme.model; public enum Status {}'),
      makeJavaFile('src/main/java/com/acme/status/Status.java', 'package com.acme.status; public enum Status {}'),
      makeJavaFile('src/main/java/com/acme/shadow/Shadowed.java', 'package com.acme.shadow; public class Shadowed {}'),
      makeJavaFile('src/main/java/com/acme/win/Shadowed.java', 'package com.acme.win; public class Shadowed {}'),
    ];

    const { graph, diagnostics } = runJavaWithDiagnostics(files);
    const out = Array.from(graph.imports.get('src/main/java/com/acme/app/App.java')!).sort();
    expect(out).toEqual([
      'src/main/java/com/acme/explicit/UnusedExplicit.java',
      'src/main/java/com/acme/model/Order.java',
      'src/main/java/com/acme/util/UnusedStatic.java',
      'src/main/java/com/acme/util/UnusedStaticWild.java',
      'src/main/java/com/acme/win/Shadowed.java',
    ]);
    // Invoice (unreferenced wildcard), both Status (collective wildcard ambiguity), shadow/Shadowed (shadowed) excluded!
    expect(diagnostics.some(d => d.reason === 'ambiguous' && d.target === '*.Status')).toBe(true);
  });

  it('handles nested classes, static nested member imports, package-private top-level classes, and java-import precedence', () => {
    const files: ValidatedFile[] = [
      makeJavaFile('src/main/java/com/acme/domain/Outer.java', [
        'package com.acme.domain;',
        'public class Outer {',
        '  public static class Inner {',
        '    public enum State { OPEN, CLOSED }',
        '  }',
        '}',
        'class PackageHelper {}',
      ].join('\n')),
      makeJavaFile('src/main/java/com/acme/domain/SamePkgExplicit.java', [
        'package com.acme.domain;',
        'import com.acme.domain.Outer.Inner;',
        'import static com.acme.domain.Outer.Inner.State.OPEN;',
        'public class SamePkgExplicit {',
        '  Outer outer; Inner inner; PackageHelper helper;',
        '}',
      ].join('\n')),
      makeJavaFile('src/main/java/com/acme/domain/UnusedSibling.java', 'package com.acme.domain; public class UnusedSibling {}'),
    ];

    const graph = buildLocalDependencyGraph(files);
    const from = 'src/main/java/com/acme/domain/SamePkgExplicit.java';
    const to = 'src/main/java/com/acme/domain/Outer.java';
    expect(graph.imports.get(from)?.has(to)).toBe(true);
    expect(graph.edgeKinds?.get(makeEdgeKey(from, to))).toBe('java-import');
    expect(graph.imports.get(from)?.has('src/main/java/com/acme/domain/UnusedSibling.java')).toBe(false);
  });

  it('enforces same-module & cross-module visibility matrix including testFixtures and duplicate FQN abstention', () => {
    const files: ValidatedFile[] = [
      makeJavaFile('mod-a/build.gradle.kts', ''),
      makeJavaFile('mod-a/src/main/java/com/acme/Svc.java', 'package com.acme; public class Svc { TestHelper h; Shared sh; }'),
      makeJavaFile('mod-a/src/test/java/com/acme/SvcTest.java', 'package com.acme; public class SvcTest { Svc s; TestHelper h; SharedFixture f; }'),
      makeJavaFile('mod-a/src/test/java/com/acme/TestHelper.java', 'package com.acme; public class TestHelper {}'),
      makeJavaFile('mod-a/src/testFixtures/java/com/acme/SharedFixture.java', 'package com.acme; public class SharedFixture {}'),
      makeJavaFile('mod-a/src/main/java/com/acme/Shared.java', 'package com.acme; public class Shared {}'),
      makeJavaFile('mod-b/build.gradle.kts', ''),
      makeJavaFile('mod-b/src/main/java/com/acme/Shared.java', 'package com.acme; public class Shared {}'),
      makeJavaFile('mod-b/src/test/java/com/acme/ConsumerTest.java', 'package com.acme; import com.acme.SharedFixture; public class ConsumerTest {}'),
      makeJavaFile('mod-c/build.gradle.kts', ''),
      makeJavaFile('mod-c/src/main/java/com/acme/c/Neutral.java', 'package com.acme.c; import com.acme.Shared; import com.acme.SharedFixture; public class Neutral {}'),
    ];

    const { graph, diagnostics } = runJavaWithDiagnostics(files);

    // main -> same-module main OK, main -> test NEVER allowed
    expect(graph.imports.get('mod-a/src/main/java/com/acme/Svc.java')?.has('mod-a/src/main/java/com/acme/Shared.java')).toBe(true);
    expect(graph.imports.get('mod-a/src/main/java/com/acme/Svc.java')?.has('mod-a/src/test/java/com/acme/TestHelper.java')).toBe(false);

    // test -> same-module main, test, testFixtures ALL allowed
    expect(Array.from(graph.imports.get('mod-a/src/test/java/com/acme/SvcTest.java')!).sort()).toEqual([
      'mod-a/src/main/java/com/acme/Svc.java',
      'mod-a/src/test/java/com/acme/TestHelper.java',
      'mod-a/src/testFixtures/java/com/acme/SharedFixture.java',
    ]);

    // cross-module test -> testFixtures allowed; cross-module main -> testFixtures forbidden
    expect(graph.imports.get('mod-b/src/test/java/com/acme/ConsumerTest.java')?.has('mod-a/src/testFixtures/java/com/acme/SharedFixture.java')).toBe(true);
    expect(graph.imports.get('mod-c/src/main/java/com/acme/c/Neutral.java')?.has('mod-a/src/testFixtures/java/com/acme/SharedFixture.java')).toBe(false);

    // cross-module duplicate FQN from neutral 3rd module -> ABSTAIN
    expect(graph.imports.get('mod-c/src/main/java/com/acme/c/Neutral.java')?.size).toBe(0);
    expect(diagnostics.some(d => d.fromPath === 'mod-c/src/main/java/com/acme/c/Neutral.java' && d.reason === 'ambiguous' && d.target === 'com.acme.Shared')).toBe(true);
  });

  it('abstains on same-module duplicate FQN across different visible source roots', () => {
    const files: ValidatedFile[] = [
      makeJavaFile('src/main/java/com/acme/Dual.java', 'package com.acme; public class Dual {}'),
      makeJavaFile('src/test/java/com/acme/Dual.java', 'package com.acme; public class Dual {}'),
      makeJavaFile('src/test/java/com/acme/UserTest.java', 'package com.acme; public class UserTest { Dual d; }'),
    ];
    const { graph, diagnostics } = runJavaWithDiagnostics(files);
    expect(graph.imports.get('src/test/java/com/acme/UserTest.java')?.size).toBe(0);
    expect(diagnostics.some(d => d.reason === 'ambiguous' && d.target === 'com.acme.Dual')).toBe(true);
  });

  it('discovers custom package-suffix roots, no-build-config repos, default-package scoping, and package-dir mismatches', () => {
    const units = [
      parseJavaCompilationUnit('code/com/acme/A.java', 'package com.acme; public class A {}'),
      parseJavaCompilationUnit('com/acme/B.java', 'package com.acme; public class B {}'),
      parseJavaCompilationUnit('wrong/dir/C.java', 'package com.acme; public class C {}'),
      parseJavaCompilationUnit('dir1/Main.java', 'public class Main { Helper h; }'),
      parseJavaCompilationUnit('dir1/Helper.java', 'public class Helper {}'),
      parseJavaCompilationUnit('dir2/Helper.java', 'public class Helper {}'),
    ];
    const fileSet = new Set(units.map(u => u.normalizedPath));
    const roots = discoverJavaSourceRoots(units, fileSet);

    expect(roots.get('code/com/acme/A.java')).toMatchObject({ sourceRoot: 'code', moduleRoot: '', kind: 'custom', discovery: 'package-suffix', packagePathMatchesDir: true });
    expect(roots.get('com/acme/B.java')).toMatchObject({ sourceRoot: '', moduleRoot: '', kind: 'custom', discovery: 'package-suffix', packagePathMatchesDir: true });
    expect(roots.get('wrong/dir/C.java')).toMatchObject({ kind: 'unknown', discovery: 'repo-root-fallback', packagePathMatchesDir: false });

    const graph = buildLocalDependencyGraph([
      makeJavaFile('dir1/Main.java', 'public class Main { Helper h; }'),
      makeJavaFile('dir1/Helper.java', 'public class Helper {}'),
      makeJavaFile('dir2/Helper.java', 'public class Helper {}'),
    ]);
    // Default package scoped strictly to exact directory
    expect(Array.from(graph.imports.get('dir1/Main.java')!)).toEqual(['dir1/Helper.java']);
  });

  it('is deterministic across input order permutations and Windows backslash paths', () => {
    const baseFiles: ValidatedFile[] = [
      makeJavaFile('mod/src/main/java/com/acme/A.java', 'package com.acme; import com.acme.sub.*; public class A { B b; S s; }'),
      makeJavaFile('mod/src/main/java/com/acme/B.java', 'package com.acme; public class B {}'),
      makeJavaFile('mod/src/main/java/com/acme/sub/S.java', 'package com.acme.sub; public class S {}'),
      makeJavaFile('mod/src/test/java/com/acme/ATest.java', 'package com.acme; public class ATest { A a; }'),
    ];

    const serialize = (files: ValidatedFile[]) => {
      const g = buildLocalDependencyGraph(files);
      const edges: string[] = [];
      for (const [from, tos] of g.imports.entries()) {
        for (const to of tos) {
          edges.push(`${from.replace(/\\/g, '/')}->${to.replace(/\\/g, '/')}:${g.edgeKinds?.get(makeEdgeKey(from, to))}`);
        }
      }
      return edges.sort();
    };

    const ref = serialize(baseFiles);
    const reversed = serialize([...baseFiles].reverse());
    const rotated = serialize([baseFiles[2], baseFiles[0], baseFiles[3], baseFiles[1]]);
    const winPaths = serialize(baseFiles.map(f => ({ ...f, relativePath: f.relativePath.replace(/\//g, '\\') })));

    expect(reversed).toEqual(ref);
    expect(rotated).toEqual(ref);
    expect(winPaths).toEqual(ref);
  });
});

describe('Java Resolver — Test Classification, Selector Integration & Ignore Defaults', () => {
  it('preserves case so production classes are never misclassified as Java tests', () => {
    const nonTests = [
      'src/main/java/com/acme/Audit.java',
      'src/main/java/com/acme/Submit.java',
      'src/main/java/com/acme/Split.java',
      'src/main/java/com/acme/Profit.java',
      'src/main/java/com/acme/Permit.java',
      'src/main/java/com/acme/Unit.java',
      'src/main/java/com/acme/Init.java',
      'src/main/java/com/acme/Limit.java',
      'src/main/java/com/acme/Credit.java',
      'src/main/java/com/acme/Debit.java',
      'src/main/java/com/acme/Commit.java',
      'src/main/java/com/acme/Contest.java',
      'src/main/java/com/acme/Attest.java',
      'src/main/java/com/acme/TestingUtils.java',
      'src/main/java/com/acme/Test.java',
    ];
    for (const p of nonTests) {
      expect(isJavaTestFile(p), `expected non-test: ${p}`).toBe(false);
      expect(isTestFile(p), `expected isTestFile non-test: ${p}`).toBe(false);
    }

    const tests = [
      'src/main/java/com/acme/OrderTest.java',
      'src/main/java/com/acme/OrderTests.java',
      'src/main/java/com/acme/OrderTestCase.java',
      'src/main/java/com/acme/TestOrder.java',
      'src/main/java/com/acme/OrderIT.java',
      'src/main/java/com/acme/OrderITCase.java',
      'src/main/java/com/acme/OrderIntegrationTest.java',
      'src/test/java/com/acme/Helper.java',
      'src/it/java/com/acme/Flow.java',
      'src/integrationTest/java/com/acme/Db.java',
    ];
    for (const p of tests) {
      expect(isJavaTestFile(p), `expected test: ${p}`).toBe(true);
      expect(isTestFile(p), `expected isTestFile test: ${p}`).toBe(true);
    }
  });

  it('admits graph-only .java dependencies and promotes same-package regression tests via CODE_EXTENSIONS and sharesModuleStem', () => {
    const files: ValidatedFile[] = [
      makeJavaFile(
        'src/main/java/com/acme/OrderRouter.java',
        'package com.acme;\nimport com.acme.util.Checksum;\npublic class OrderRouter { void routeOrders() { Checksum.calc(); } }\n'
      ),
      makeJavaFile(
        'src/main/java/com/acme/util/Checksum.java',
        'package com.acme.util;\npublic class Checksum { public static int calc() { return 42; } }\n'
      ),
      makeJavaFile(
        'src/test/java/com/acme/OrderRouterTest.java',
        'package com.acme;\npublic class OrderRouterTest { void check() { new OrderRouter().routeOrders(); } }\n'
      ),
      makeJavaFile(
        'src/main/java/com/acme/Unrelated.java',
        'package com.acme;\npublic class Unrelated {}\n'
      ),
    ];

    const res = selectTaskFiles(files, 'Fix OrderRouter routing logic and add regression tests');
    const selected = new Set(res.selectedFiles.map(f => f.relativePath));
    expect(selected.has('src/main/java/com/acme/OrderRouter.java')).toBe(true);
    expect(selected.has('src/main/java/com/acme/util/Checksum.java')).toBe(true);
    expect(selected.has('src/test/java/com/acme/OrderRouterTest.java')).toBe(true);
    expect(selected.has('src/main/java/com/acme/Unrelated.java')).toBe(false);

    const dep = res.metadata.decisions.find(d => d.path === 'src/main/java/com/acme/util/Checksum.java');
    expect(dep?.reasons).toContain('local-import-dependency');
    expect(dep?.dependencyEdges?.[0].edgeKind).toBe('java-import');

    const testDec = res.metadata.decisions.find(d => d.path === 'src/test/java/com/acme/OrderRouterTest.java');
    expect(testDec?.relationshipKind).toBe('direct-regression-test');
    expect(testDec?.dependencyEdges?.[0].edgeKind).toBe('java-same-package');
  });

  it('prunes Maven target/** and Gradle .gradle/** artifacts by default in getFiles', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-java-ignore-'));
    try {
      fs.mkdirSync(path.join(tmp, 'src/main/java/com/acme'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'target/generated-sources/com/acme'), { recursive: true });
      fs.mkdirSync(path.join(tmp, '.gradle/cache'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'src/main/java/com/acme/Real.java'), 'package com.acme; class Real {}\n');
      fs.writeFileSync(path.join(tmp, 'target/generated-sources/com/acme/Gen.java'), 'package com.acme; class Gen {}\n');
      fs.writeFileSync(path.join(tmp, '.gradle/cache/Temp.java'), 'class Temp {}\n');

      const files = await getFiles(tmp);
      expect(files.map(f => f.relativePath)).toEqual(['src/main/java/com/acme/Real.java']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('handles adversarial large lines, deep brace nesting, and 500-file multi-module repos cleanly', () => {
    const giantLine = `String s = "${'a\\"\\\\'.repeat(12000)}";\nimport com.acme.Real;\n`;
    const scan = stripJavaCommentsAndLiterals(giantLine);
    expect(scan.stripped.length).toBe(giantLine.length);

    const deepBraces = `class Root { ${'{'.repeat(1500)} ${'}'.repeat(1500)} }`;
    expect(() => parseJavaCompilationUnit('Root.java', deepBraces)).not.toThrow();

    const synth: ValidatedFile[] = [];
    for (let m = 0; m < 10; m++) {
      for (let c = 0; c < 50; c++) {
        const pkg = `com.acme.mod${m}`;
        const imp = c > 0 ? `import ${pkg}.Class${c - 1};` : '';
        synth.push(
          makeJavaFile(
            `mod-${m}/src/main/java/com/acme/mod${m}/Class${c}.java`,
            `package ${pkg};\n${imp}\npublic class Class${c} {}\n`
          )
        );
      }
    }
    const t0 = Date.now();
    const graph = buildLocalDependencyGraph(synth);
    const elapsedMs = Date.now() - t0;
    expect(graph.imports.get('mod-0/src/main/java/com/acme/mod0/Class1.java')?.size).toBe(1);
    expect(elapsedMs).toBeLessThan(5000); // generous non-flaky ceiling; report measured timing
  });
});

describe('Java Resolver — Independent Review Regressions', () => {
  it('handles UTF-8 BOM before package, first import, and package-private top-level class', () => {
    const files: ValidatedFile[] = [
      makeJavaFile('src/main/java/com/acme/A.java', '\uFEFFpackage com.acme;\npublic class A {}\n'),
      makeJavaFile('src/main/java/com/acme/B.java', '\uFEFFpackage com.acme;\nimport com.acme.A;\npublic class B { A a; }\n'),
      makeJavaFile('src/main/java/Main.java', '\uFEFFimport com.acme.A;\nimport com.acme.B;\nclass Main {}\n'),
    ];
    const uMain = parseJavaCompilationUnit('src/main/java/Main.java', files[2].content);
    expect(uMain.imports.map(i => i.rawTarget)).toEqual(['com.acme.A', 'com.acme.B']);
    expect(uMain.types.map(t => t.simpleName)).toEqual(['Main']);

    const graph = buildLocalDependencyGraph(files);
    expect(Array.from(graph.imports.get('src/main/java/com/acme/B.java')!)).toEqual(['src/main/java/com/acme/A.java']);
  });

  it('does not treat numeric literal suffixes or hex tails as referenced identifiers', () => {
    const files: ValidatedFile[] = [
      makeJavaFile('src/main/java/com/acme/Calc.java', [
        'package com.acme;',
        'import com.acme.num.*;',
        'public class Calc {',
        '  long a = 100L;',
        '  float b = 1.5f;',
        '  double c = 2.0D;',
        '  int h = 0xCAFE;',
        '  double e = 1e5D;',
        '  long bin = 0b1010L;',
        '}',
      ].join('\n')),
      makeJavaFile('src/main/java/com/acme/L.java', 'package com.acme; public class L {}'),
      makeJavaFile('src/main/java/com/acme/D.java', 'package com.acme; public class D {}'),
      makeJavaFile('src/main/java/com/acme/num/F.java', 'package com.acme.num; public class F {}'),
      makeJavaFile('src/main/java/com/acme/num/L.java', 'package com.acme.num; public class L {}'),
    ];
    const graph = buildLocalDependencyGraph(files);
    expect(graph.imports.get('src/main/java/com/acme/Calc.java')?.size).toBe(0);
  });

  it('tracks exact line/column spans for bare CR and CRLF line terminators and astral Unicode identifiers', () => {
    const crSrc = 'package com.acme;\r// comment\rimport com.acme.Foo;\rclass A {}\r';
    const crUnit = parseJavaCompilationUnit('A.java', crSrc);
    expect(crUnit.imports[0].span.line).toBe(3);
    expect(crUnit.imports[0].span.column).toBe(1);
    expect(crUnit.types[0].span.line).toBe(4);
    expect(crUnit.types[0].span.column).toBe(1);

    const crlfSrc = 'package com.acme;\r\nimport com.acme.Foo;\r\npublic class A {}\r\n';
    const crlfUnit = parseJavaCompilationUnit('A.java', crlfSrc);
    expect(crlfUnit.imports[0].span).toMatchObject({ line: 2, column: 1 });
    expect(crlfUnit.types[0].span).toMatchObject({ line: 3, column: 8 });

    const astralUnit = parseJavaCompilationUnit('Astral.java', 'class \u{1D400} {}');
    expect(astralUnit.types.map(t => t.simpleName)).toEqual(['\u{1D400}']);
  });

  it('aligns same-module custom root visibility, protects e2e roots, aligns Rule B moduleRoot, and handles test-named modules', () => {
    const files: ValidatedFile[] = [
      makeJavaFile('pom.xml', ''),
      makeJavaFile('mod-a/src/main/java/com/acme/App.java', 'package com.acme; import com.acme.custom.Helper; public class App { Helper h; }'),
      makeJavaFile('mod-a/src/test/java/com/acme/AppTest.java', 'package com.acme; import com.acme.custom.Helper; public class AppTest {}'),
      makeJavaFile('mod-a/src/custom/java/com/acme/custom/Helper.java', 'package com.acme.custom; public class Helper {}'),
      makeJavaFile('mod-a/gen/com/acme/Gen.java', 'package com.acme; public class Gen {}'),
      makeJavaFile('mod-a/src/e2e/java/com/acme/E2eHelper.java', 'package com.acme; public class E2eHelper {}'),
      makeJavaFile('mod-b/pom.xml', ''),
      makeJavaFile('mod-b/src/main/java/com/acme/Other.java', 'package com.acme; import com.acme.E2eHelper; public class Other {}'),
    ];
    const graph = buildLocalDependencyGraph(files);
    // Same-module main and test both see same-module custom root
    expect(graph.imports.get('mod-a/src/main/java/com/acme/App.java')?.has('mod-a/src/custom/java/com/acme/custom/Helper.java')).toBe(true);
    expect(graph.imports.get('mod-a/src/test/java/com/acme/AppTest.java')?.has('mod-a/src/custom/java/com/acme/custom/Helper.java')).toBe(true);
    // Cross-module main cannot see mod-a's e2e test root
    expect(graph.imports.get('mod-b/src/main/java/com/acme/Other.java')?.size).toBe(0);

    // Rule B generated root inherits moduleRoot 'mod-a' from Rule A even with only root pom.xml
    const units = files
      .filter(f => f.relativePath.endsWith('.java'))
      .map(f => parseJavaCompilationUnit(f.relativePath, f.content));
    const roots = discoverJavaSourceRoots(units, new Set(files.map(f => f.relativePath)));
    expect(roots.get('mod-a/gen/com/acme/Gen.java')?.moduleRoot).toBe('mod-a');
    expect(roots.get('mod-a/src/e2e/java/com/acme/E2eHelper.java')?.kind).toBe('integration-test');

    // Module literally named `test/` must not be misclassified as a test root when sourceRoot === moduleRoot
    const testModUnits = [parseJavaCompilationUnit('test/com/acme/Prod.java', 'package com.acme; public class Prod {}')];
    const testModRoots = discoverJavaSourceRoots(testModUnits, new Set(['test/pom.xml', 'test/com/acme/Prod.java']));
    expect(testModRoots.get('test/com/acme/Prod.java')).toMatchObject({
      sourceRoot: 'test',
      moduleRoot: 'test',
      kind: 'custom',
    });
  });

  it('rejects cross-module default-package imports, suppresses self-import unresolved diagnostics, and shadows wildcards with nested types', () => {
    const files: ValidatedFile[] = [
      makeJavaFile('mod-a/pom.xml', ''),
      makeJavaFile('mod-a/Main.java', 'import Helper; public class Main {}'),
      makeJavaFile('mod-b/pom.xml', ''),
      makeJavaFile('mod-b/Helper.java', 'public class Helper {}'),
      makeJavaFile('mod-a/src/main/java/com/acme/Self.java', 'package com.acme;\nimport static com.acme.Self.CONST;\npublic class Self { public static final int CONST = 1; }'),
      makeJavaFile('mod-a/src/main/java/com/acme/app/ShadowApp.java', [
        'package com.acme.app;',
        'import com.acme.model.*;',
        'public class ShadowApp {',
        '  static class Order {}',
        '  Order o;',
        '}',
      ].join('\n')),
      makeJavaFile('mod-a/src/main/java/com/acme/model/Order.java', 'package com.acme.model; public class Order {}'),
      makeJavaFile('mod-a/src/main/java/com/acme/app/package-info.java', '@AppAnno\npackage com.acme.app;\nimport com.acme.anno.AppAnno;\n'),
      makeJavaFile('mod-a/src/main/java/com/acme/anno/AppAnno.java', 'package com.acme.anno; public @interface AppAnno {}'),
    ];
    const { graph, diagnostics } = runJavaWithDiagnostics(files);
    expect(graph.imports.get('mod-a/Main.java')?.size).toBe(0);
    expect(diagnostics.some(d => d.fromPath === 'mod-a/src/main/java/com/acme/Self.java' && d.reason === 'unresolved')).toBe(false);
    expect(graph.imports.get('mod-a/src/main/java/com/acme/app/ShadowApp.java')?.size).toBe(0);
    expect(Array.from(graph.imports.get('mod-a/src/main/java/com/acme/app/package-info.java')!)).toEqual([
      'mod-a/src/main/java/com/acme/anno/AppAnno.java',
    ]);
  });

  it('prunes nested multi-module mod-a/target/** and mod-a/.gradle/** by default and rejects non-Java files in isJavaTestFile', async () => {
    expect(isJavaTestFile('src/test/resources/data.json')).toBe(false);
    expect(isJavaTestFile('src/test/java/README.md')).toBe(false);
    expect(isJavaTestFile('src/main/java/com/acme/OAuthIT.java')).toBe(true);
    expect(isJavaTestFile('src/main/java/com/acme/S3IT.java')).toBe(true);
    expect(isJavaTestFile('src/main/java/com/acme/HTTPIT.java')).toBe(false); // documented uppercase-acronym tradeoff
    expect(isJavaTestFile('src/main/java/com/acme/PERMIT.java')).toBe(false);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-java-nested-ignore-'));
    try {
      fs.mkdirSync(path.join(tmp, 'mod-a/src/main/java/com/acme'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'mod-a/target/generated-sources/com/acme'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'mod-a/.gradle/cache'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'mod-a/src/main/java/com/acme/Keep.java'), 'package com.acme; class Keep {}\n');
      fs.writeFileSync(path.join(tmp, 'mod-a/target/generated-sources/com/acme/SkipGen.java'), 'package com.acme; class SkipGen {}\n');
      fs.writeFileSync(path.join(tmp, 'mod-a/.gradle/cache/SkipCache.java'), 'class SkipCache {}\n');

      const files = await getFiles(tmp);
      expect(files.map(f => f.relativePath)).toEqual(['mod-a/src/main/java/com/acme/Keep.java']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('documents the identifier-based heuristic boundary when a method shares a sibling type name', () => {
    const files: ValidatedFile[] = [
      makeJavaFile('src/main/java/com/acme/Caller.java', 'package com.acme; public class Caller { void Status() {} }'),
      makeJavaFile('src/main/java/com/acme/Status.java', 'package com.acme; public enum Status { OK }'),
    ];
    const graph = buildLocalDependencyGraph(files);
    // Documented WS3B heuristic boundary: same-package edge is emitted on matching identifier token
    expect(graph.edgeKinds?.get(makeEdgeKey('src/main/java/com/acme/Caller.java', 'src/main/java/com/acme/Status.java'))).toBe('java-same-package');
  });

  it('parses sealed/non-sealed classes, annotated record components, nested annotations, and static nested wildcard imports', () => {
    const src = [
      'package module;',
      'import module.sub.Helper;',
      'import static module.sub.Outer.Inner.*;',
      '@Container({ @Item(type = Helper.class) })',
      'public sealed class Base permits Sub {',
      '  public record Rec(@Anno(a = 1 < 2 ? 3 : 4) String id) {}',
      '}',
      'non-sealed class Sub extends Base {}',
    ].join('\n');
    const unit = parseJavaCompilationUnit('src/main/java/module/Base.java', src);
    expect(unit.packageDecl?.name).toBe('module');
    expect(unit.imports).toHaveLength(2);
    expect(unit.imports[0].rawTarget).toBe('module.sub.Helper');
    expect(unit.imports[1]).toMatchObject({ isStatic: true, isWildcard: true, rawTarget: 'module.sub.Outer.Inner' });
    expect(unit.types.map(t => `${t.kind}:${t.typePath}`)).toEqual([
      'class:Base',
      'record:Base.Rec',
      'class:Sub',
    ]);
  });

  it('supports sharesModuleStem affinity for Java IntegrationTest, TestCase, IT, ITCase, and TestFoo naming', () => {
    const suffixes = [
      'src/test/java/com/acme/PaymentEngineIntegrationTest.java',
      'src/test/java/com/acme/PaymentEngineTestCase.java',
      'src/it/java/com/acme/PaymentEngineIT.java',
      'src/it/java/com/acme/PaymentEngineITCase.java',
      'src/test/java/com/acme/TestPaymentEngine.java',
    ];
    for (const testPath of suffixes) {
      const files: ValidatedFile[] = [
        makeJavaFile('src/main/java/com/acme/PaymentEngine.java', 'package com.acme;\npublic class PaymentEngine { void settle() {} }\n'),
        makeJavaFile(testPath, 'package com.acme;\npublic class T { void run() { new PaymentEngine().settle(); } }\n'),
      ];
      const res = selectTaskFiles(files, 'Fix PaymentEngine settle logic and add regression tests');
      const dec = res.metadata.decisions.find(d => d.path === testPath);
      expect(dec?.relationshipKind, `expected direct-regression-test for ${testPath}`).toBe('direct-regression-test');
    }
  });
});

describe('Java Resolver — PR #5 Review Regressions', () => {
  it('H1: prunes nested Gradle mod-a/build/** output so generated copies do not delete real edges', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-java-nested-build-'));
    try {
      fs.mkdirSync(path.join(tmp, 'mod-a/src/main/java/com/acme'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'mod-a/build/generated/sources/com/acme'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'mod-b/src/main/java/com/acme/user'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'mod-a/build.gradle.kts'), '');
      fs.writeFileSync(path.join(tmp, 'mod-b/build.gradle.kts'), '');
      fs.writeFileSync(
        path.join(tmp, 'mod-a/src/main/java/com/acme/Gen.java'),
        'package com.acme; public class Gen {}\n'
      );
      fs.writeFileSync(
        path.join(tmp, 'mod-a/build/generated/sources/com/acme/Gen.java'),
        'package com.acme; public class Gen {}\n'
      );
      fs.writeFileSync(
        path.join(tmp, 'mod-b/src/main/java/com/acme/user/User.java'),
        'package com.acme.user; import com.acme.Gen; public class User { Gen g; }\n'
      );

      const files = await getFiles(tmp);
      const relPaths = files.map(f => f.relativePath).sort();
      expect(relPaths).toEqual([
        'mod-a/build.gradle.kts',
        'mod-a/src/main/java/com/acme/Gen.java',
        'mod-b/build.gradle.kts',
        'mod-b/src/main/java/com/acme/user/User.java',
      ]);

      const graph = buildLocalDependencyGraph(files);
      expect(Array.from(graph.imports.get('mod-b/src/main/java/com/acme/user/User.java')!)).toEqual([
        'mod-a/src/main/java/com/acme/Gen.java',
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('H2: scales linearly for 2,000 files in a single package with exact edge resolution', () => {
    const count = 2000;
    const files: ValidatedFile[] = [];
    for (let i = 0; i < count; i++) {
      const ref = i > 0 ? `C${i - 1} prev;` : '';
      files.push(
        makeJavaFile(
          `src/main/java/com/acme/flat/C${i}.java`,
          `package com.acme.flat;\npublic class C${i} { ${ref} }\n`
        )
      );
    }

    const t0 = Date.now();
    const graph = buildLocalDependencyGraph(files);
    const elapsedMs = Date.now() - t0;

    expect(graph.imports.get('src/main/java/com/acme/flat/C0.java')?.size).toBe(0);
    expect(Array.from(graph.imports.get('src/main/java/com/acme/flat/C1.java')!)).toEqual([
      'src/main/java/com/acme/flat/C0.java',
    ]);
    expect(Array.from(graph.imports.get(`src/main/java/com/acme/flat/C${count - 1}.java`)!)).toEqual([
      `src/main/java/com/acme/flat/C${count - 2}.java`,
    ]);
    // Generous non-flaky ceiling; quadratic implementation would blow far past this on 2,000 files
    expect(elapsedMs).toBeLessThan(15000);
  });

  it('H3: abstains on cross-module collective wildcard ambiguity while keeping same-FQN tiering', () => {
    const files: ValidatedFile[] = [
      makeJavaFile('mod-a/build.gradle.kts', ''),
      makeJavaFile('mod-b/build.gradle.kts', ''),
      // Distinct packages a.Status (mod-a) vs b.Status (mod-b) -> AMBIGUOUS across wildcard imports
      makeJavaFile('mod-a/src/main/java/a/Status.java', 'package a; public enum Status {}'),
      makeJavaFile('mod-b/src/main/java/b/Status.java', 'package b; public enum Status {}'),
      makeJavaFile(
        'mod-a/src/main/java/p/App.java',
        'package p; import a.*; import b.*; public class App { Status s; }'
      ),
      // Same FQN c.Shared in both mod-a and mod-b -> tiering picks same-module mod-a
      makeJavaFile('mod-a/src/main/java/c/Shared.java', 'package c; public class Shared {}'),
      makeJavaFile('mod-b/src/main/java/c/Shared.java', 'package c; public class Shared {}'),
      makeJavaFile(
        'mod-a/src/main/java/q/TierApp.java',
        'package q; import c.*; public class TierApp { Shared sh; }'
      ),
    ];

    const { graph, diagnostics } = runJavaWithDiagnostics(files);
    expect(graph.imports.get('mod-a/src/main/java/p/App.java')?.size).toBe(0);
    expect(
      diagnostics.some(
        d =>
          d.fromPath === 'mod-a/src/main/java/p/App.java' &&
          d.reason === 'ambiguous' &&
          d.target === '*.Status'
      )
    ).toBe(true);

    expect(Array.from(graph.imports.get('mod-a/src/main/java/q/TierApp.java')!)).toEqual([
      'mod-a/src/main/java/c/Shared.java',
    ]);
  });

  it('H4: suppresses same-package sibling edge when shadowed by own direct nested type', () => {
    const files: ValidatedFile[] = [
      makeJavaFile(
        'src/main/java/p/A.java',
        'package p; public class A { static class Order {} Order o; }'
      ),
      makeJavaFile('src/main/java/p/Order.java', 'package p; public class Order {}'),
    ];
    const graph = buildLocalDependencyGraph(files);
    expect(graph.imports.get('src/main/java/p/A.java')?.size).toBe(0);
  });

  it('H5: resolves type-import-on-demand `import Outer.*;` and abstains on collision with package wildcard', () => {
    const files: ValidatedFile[] = [
      makeJavaFile(
        'src/main/java/com/acme/outer/Outer.java',
        'package com.acme.outer; public class Outer { public static class Inner {} public static class Unused {} }'
      ),
      makeJavaFile(
        'src/main/java/com/acme/app/App.java',
        'package com.acme.app; import com.acme.outer.Outer.*; public class App { Inner x; }'
      ),
      makeJavaFile(
        'src/main/java/com/acme/other/Inner.java',
        'package com.acme.other; public class Inner {}'
      ),
      makeJavaFile(
        'src/main/java/com/acme/app/Ambig.java',
        'package com.acme.app; import com.acme.outer.Outer.*; import com.acme.other.*; public class Ambig { Inner x; }'
      ),
      makeJavaFile(
        'src/main/java/com/acme/app/Unref.java',
        'package com.acme.app; import com.acme.outer.Outer.*; public class Unref {}'
      ),
    ];

    const { graph, diagnostics } = runJavaWithDiagnostics(files);
    expect(Array.from(graph.imports.get('src/main/java/com/acme/app/App.java')!)).toEqual([
      'src/main/java/com/acme/outer/Outer.java',
    ]);
    expect(graph.imports.get('src/main/java/com/acme/app/Unref.java')?.size).toBe(0);
    expect(graph.imports.get('src/main/java/com/acme/app/Ambig.java')?.size).toBe(0);
    expect(
      diagnostics.some(
        d =>
          d.fromPath === 'src/main/java/com/acme/app/Ambig.java' &&
          d.reason === 'ambiguous' &&
          d.target === '*.Inner'
      )
    ).toBe(true);
  });

  it('H6 & M12 & DEF-1: classifies test-like source sets consistently and blocks cross-module main->test-fixtures', () => {
    const cases: Array<{ path: string; expectedKind: string }> = [
      { path: 'mod-a/src/test-fixtures/java/com/acme/Fixture.java', expectedKind: 'test-fixtures' },
      { path: 'mod-a/src/e2eTest/java/com/acme/E2e.java', expectedKind: 'integration-test' },
      { path: 'mod-a/src/sharedTest/java/com/acme/Shared.java', expectedKind: 'integration-test' },
      { path: 'mod-a/src/androidTest/java/com/acme/Android.java', expectedKind: 'integration-test' },
      { path: 'mod-a/src/benchmark/java/com/acme/Bench.java', expectedKind: 'test' },
      { path: 'mod-a/src/jcstress/java/com/acme/Stress.java', expectedKind: 'test' },
    ];
    const files: ValidatedFile[] = [
      makeJavaFile('mod-a/build.gradle.kts', ''),
      makeJavaFile('mod-b/build.gradle.kts', ''),
      ...cases.map(c => {
        const className = path.posix.basename(c.path, '.java');
        return makeJavaFile(c.path, `package com.acme; public class ${className} {}`);
      }),
      makeJavaFile(
        'mod-b/src/main/java/q/App.java',
        'package q; import com.acme.Fixture; public class App {}'
      ),
      makeJavaFile(
        'mod-b/src/test/java/q/AppTest.java',
        'package q; import com.acme.Fixture; public class AppTest {}'
      ),
    ];

    const units = files
      .filter(f => f.relativePath.endsWith('.java'))
      .map(f => parseJavaCompilationUnit(f.relativePath, f.content));
    const roots = discoverJavaSourceRoots(units, new Set(files.map(f => f.relativePath)));

    for (const c of cases) {
      expect(roots.get(c.path)?.kind, `root kind for ${c.path}`).toBe(c.expectedKind);
      expect(isJavaTestFile(c.path), `isJavaTestFile for ${c.path}`).toBe(true);
      expect(isTestFile(c.path), `isTestFile for ${c.path}`).toBe(true);
    }

    const graph = buildLocalDependencyGraph(files);
    // Cross-module main must NOT see mod-a/src/test-fixtures/java (even though class Fixture exists)
    expect(graph.imports.get('mod-b/src/main/java/q/App.java')?.size).toBe(0);
    // Positive control: cross-module test consumer CAN resolve mod-a/src/test-fixtures/java/com/acme/Fixture.java
    expect(Array.from(graph.imports.get('mod-b/src/test/java/q/AppTest.java')!)).toEqual([
      'mod-a/src/test-fixtures/java/com/acme/Fixture.java',
    ]);
  });

  it('M1 & M2: restores legacy test directory/dot rules for .java, avoids prod test-segment FP, handles .JAVA in sharesModuleStem, and exports diagnostics API', () => {
    expect(isTestFile('tests/Foo.java')).toBe(true);
    expect(isTestFile('test/Foo.java')).toBe(true);
    expect(isTestFile('__tests__/Foo.java')).toBe(true);
    expect(isTestFile('src/main/java/com/acme/Foo.test.java')).toBe(true);
    expect(isTestFile('src/main/java/com/acme/test/Foo.java')).toBe(false);
    expect(isTestFile('src/main/java/com/acme/tests/Foo.java')).toBe(false);
    expect(isTestFile('test/src/main/java/com/acme/Foo.java')).toBe(false);
    expect(isJavaTestFile('src/main/java/com/acme/FooTest.JAVA')).toBe(true);
    expect(isTestFile('src/main/java/com/acme/FooTest.JAVA')).toBe(true);
    expect(isTestFile('src/main/java/com/acme/Contest.java')).toBe(false);
    expect(resolveJavaGraphWithDiagnosticsFromEntry).toBe(resolveJavaGraphWithDiagnostics);

    // sharesModuleStem honors uppercase .JAVA extension
    const upperRes = selectTaskFiles(
      [
        makeJavaFile('src/main/java/com/acme/PaymentEngine.java', 'package com.acme;\npublic class PaymentEngine { void settle() {} }\n'),
        makeJavaFile('src/test/java/com/acme/PaymentEngineTest.JAVA', 'package com.acme;\npublic class PaymentEngineTest { void run() { new PaymentEngine().settle(); } }\n'),
      ],
      'Fix PaymentEngine settle logic and add regression tests'
    );
    expect(
      upperRes.metadata.decisions.find(d => d.path === 'src/test/java/com/acme/PaymentEngineTest.JAVA')?.relationshipKind
    ).toBe('direct-regression-test');
  });

  it('M3: allows user negation patterns to re-include files inside default-ignored target/**', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-java-negate-'));
    try {
      fs.mkdirSync(path.join(tmp, 'src/main/java/com/acme/target'), { recursive: true });
      fs.writeFileSync(
        path.join(tmp, 'src/main/java/com/acme/target/Target.java'),
        'package com.acme.target; public class Target {}\n'
      );

      const defaultFiles = await getFiles(tmp);
      expect(defaultFiles).toEqual([]);

      const reincluded = await getFiles(tmp, ['!**/target/**']);
      expect(reincluded.map(f => f.relativePath)).toEqual([
        'src/main/java/com/acme/target/Target.java',
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('M5: resolves duplicate normalized paths (POSIX and backslash) deterministically regardless of input order', () => {
    const fPosix = makeJavaFile('mod/src/main/java/a/B.java', 'package a; public class B {}');
    const fWin = makeJavaFile('mod\\src\\main\\java\\a\\B.java', 'package a; public class B {}');
    const fUser = makeJavaFile('mod/src/main/java/a/User.java', 'package a; public class User { B b; }');

    const targetOf = (arr: ValidatedFile[]) => {
      const g = buildLocalDependencyGraph(arr);
      return Array.from(g.imports.get('mod/src/main/java/a/User.java')!);
    };

    expect(targetOf([fPosix, fWin, fUser])).toEqual(targetOf([fWin, fPosix, fUser]));
    expect(targetOf([fPosix, fWin, fUser])).toEqual(['mod/src/main/java/a/B.java']);
  });

  it('M8: ignores dotted member accesses (e.g. Map.Entry, @Outer.Inner) in referencedIdentifiers', () => {
    const files: ValidatedFile[] = [
      makeJavaFile(
        'src/main/java/p/User.java',
        [
          'package p;',
          '@Outer.Inner',
          'public class User {',
          '  java.util.Map.Entry<String, String> e;',
          '  Object v = Holder.Status;',
          '}',
        ].join('\n')
      ),
      makeJavaFile('src/main/java/p/Entry.java', 'package p; public class Entry {}'),
      makeJavaFile('src/main/java/p/Inner.java', 'package p; public @interface Inner {}'),
      makeJavaFile('src/main/java/p/Status.java', 'package p; public enum Status {}'),
    ];
    const graph = buildLocalDependencyGraph(files);
    expect(graph.imports.get('src/main/java/p/User.java')?.size).toBe(0);
  });

  it('M11: forbids importing an unnamed-package type into a named package within the same module', () => {
    const files: ValidatedFile[] = [
      makeJavaFile('mod-a/pom.xml', ''),
      makeJavaFile('mod-a/Helper.java', 'public class Helper {}'),
      makeJavaFile('mod-a/src/main/java/p/Main.java', 'package p; import Helper; public class Main {}'),
    ];
    const graph = buildLocalDependencyGraph(files);
    expect(graph.imports.get('mod-a/src/main/java/p/Main.java')?.size).toBe(0);
  });

  it('L2: scopes Java enum|record declaration bonus away from Python files', () => {
    const pyFiles: ValidatedFile[] = [
      makeJavaFile('pkg/alpha.py', 'def f():\n    record payload = 1\n    return payload\n'),
      makeJavaFile('pkg/bravo.py', 'def f():\n    other  payload = 1\n    return payload\n'),
      makeJavaFile('pkg/gamma.py', 'def unrelated():\n    return 42\n'),
      makeJavaFile('pkg/delta.py', 'def another():\n    return 99\n'),
      makeJavaFile('pkg/epsilon.py', 'def misc():\n    return 0\n'),
    ];
    const res = selectTaskFiles(pyFiles, 'update payload');
    const scoreAlpha = res.metadata.decisions.find(d => d.path === 'pkg/alpha.py')?.score;
    const scoreBravo = res.metadata.decisions.find(d => d.path === 'pkg/bravo.py')?.score;
    expect(scoreAlpha).toBeDefined();
    expect(scoreAlpha).toBe(scoreBravo);
  });
});
