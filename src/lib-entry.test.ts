import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync, spawnSync } from 'child_process';
import { pathToFileURL } from 'url';

describe('Library / CLI Entry Split (DEF-LIB-IMPORT)', () => {
  const projectRoot = path.resolve(__dirname, '..');
  const libPath = path.resolve(projectRoot, 'dist/index.mjs');
  const libTypesPath = path.resolve(projectRoot, 'dist/index.d.mts');
  const cliPath = path.resolve(projectRoot, 'dist/cli.mjs');
  const tscBin = path.resolve(projectRoot, 'node_modules/.bin/tsc');
  let tempDir: string;
  let consumerDir: string;

  beforeAll(() => {
    if (!fs.existsSync(libPath) || !fs.existsSync(libTypesPath) || !fs.existsSync(cliPath)) {
      execSync('npm run build', { cwd: projectRoot, stdio: 'pipe' });
    }

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-ph2-'));
    consumerDir = path.join(tempDir, 'consumer');
    fs.mkdirSync(path.join(consumerDir, 'node_modules'), { recursive: true });
    fs.symlinkSync(projectRoot, path.join(consumerDir, 'node_modules', 'codewinnow'), 'dir');
  });

  afterAll(() => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('has coherent package.json exports, main, types, and bin pointing to built artifacts', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf-8'));

    expect(pkg.main).toBe('./dist/index.mjs');
    expect(pkg.types).toBe('./dist/index.d.mts');
    expect(pkg.exports).toEqual({
      '.': {
        types: './dist/index.d.mts',
        import: './dist/index.mjs',
        default: './dist/index.mjs',
      },
      './package.json': './package.json',
    });
    expect(pkg.sideEffects).toBeUndefined();
    expect(pkg.bin).toEqual({
      codewinnow: './dist/cli.mjs',
    });

    expect(fs.existsSync(libPath)).toBe(true);
    expect(fs.existsSync(libTypesPath)).toBe(true);
    expect(fs.existsSync(cliPath)).toBe(true);

    const libSource = fs.readFileSync(libPath, 'utf-8');
    expect(libSource.startsWith('#!')).toBe(false);
    expect(libSource).not.toMatch(/from\s+["'](commander|chalk|ora)["']/);
    expect(libSource).not.toContain('program.parse');

    const cliSource = fs.readFileSync(cliPath, 'utf-8');
    expect(cliSource.startsWith('#!/usr/bin/env node\n')).toBe(true);
  });

  it.each([
    ['--unknown-hostile-flag'],
    ['--help'],
    ['-h'],
    ['--version'],
    ['-V'],
    ['--format', 'invalid', '--unknown'],
    ['--model', 'bogus'],
    ['-o', 'out.md'],
    ['--task', 'x'],
    ['/nonexistent/path'],
  ])('imports library entry with hostile argv (%j) without parsing, exiting, printing, or creating files', (...hostileArgs) => {
    const argvCwd = fs.mkdtempSync(path.join(tempDir, 'argv-cwd-'));
    try {
      const script = `
        const argvBefore = JSON.stringify(process.argv);
        import(${JSON.stringify(pathToFileURL(libPath).href)}).then((mod) => {
          const expected = [
            'selectTaskFiles',
            'ALGORITHM_VERSION',
            'MANIFEST_SCHEMA_VERSION',
            'TOOL_VERSION',
            'buildManifest',
            'processFull',
            'processDryRun',
            'getFiles',
          ];
          const missing = expected.filter((k) => !(k in mod));
          process.stdout.write(JSON.stringify({
            ok: missing.length === 0,
            missing,
            argvUnchanged: JSON.stringify(process.argv) === argvBefore,
          }));
        });
      `;

      const result = spawnSync(process.execPath, ['-e', script, '--', ...hostileArgs], {
        cwd: argvCwd,
        encoding: 'utf-8',
      });

      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      expect(JSON.parse(result.stdout)).toEqual({ ok: true, missing: [], argvUnchanged: true });
      expect(fs.readdirSync(argvCwd)).toEqual([]);
    } finally {
      fs.rmSync(argvCwd, { recursive: true, force: true });
    }
  });

  it('imports CLI entry directly with hostile argv without running program.parse()', () => {
    const script = `
      import(${JSON.stringify(pathToFileURL(cliPath).href)}).then(() => {
        process.stdout.write('IMPORTED_CLEANLY');
      });
    `;

    const result = spawnSync(process.execPath, ['-e', script, '--', '--unknown-hostile-flag', '--help'], {
      cwd: tempDir,
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('IMPORTED_CLEANLY');
  });

  it('executes CLI cleanly via symlinked bin path (simulating npx / node_modules/.bin)', () => {
    const binLink = path.join(tempDir, 'codewinnow');
    fs.symlinkSync(cliPath, binLink);

    const helpRes = spawnSync(process.execPath, [binLink, '--help'], {
      cwd: tempDir,
      encoding: 'utf-8',
    });
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).toContain('Usage: codewinnow');

    const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf-8'));
    const verRes = spawnSync(process.execPath, [binLink, '--version'], {
      cwd: tempDir,
      encoding: 'utf-8',
    });
    expect(verRes.status).toBe(0);
    expect(verRes.stdout.trim()).toBe(pkg.version);
  });

  it('resolves package exports at runtime and in TypeScript (NodeNext) for a consumer', () => {
    const consumerPkg = path.join(consumerDir, 'package.json');
    fs.writeFileSync(consumerPkg, JSON.stringify({ name: 'consumer-test', type: 'module' }, null, 2));

    const runtimeRes = spawnSync(
      process.execPath,
      [
        '-e',
        `import('codewinnow').then((m) => {
          const out = m.selectTaskFiles([
            {
              relativePath: 'src/auth.ts',
              content: 'export function authMiddleware() { return true; }',
              bytes: 49,
              redacted: false,
            },
          ], 'add auth middleware');
          process.stdout.write(JSON.stringify({ selected: out.selectedFiles.length, first: out.selectedFiles[0]?.relativePath, algo: m.ALGORITHM_VERSION }));
        });`,
        '--',
        '--hostile-consumer-flag',
      ],
      { cwd: consumerDir, encoding: 'utf-8' }
    );
    expect(runtimeRes.status).toBe(0);
    expect(runtimeRes.stderr).toBe('');
    const parsed = JSON.parse(runtimeRes.stdout);
    expect(parsed.selected).toBe(1);
    expect(parsed.first).toBe('src/auth.ts');
    expect(typeof parsed.algo).toBe('string');

    // Verify importing internal CLI path is blocked by package exports map
    const blockedRes = spawnSync(
      process.execPath,
      ['-e', `import('codewinnow/dist/cli.mjs').catch((err) => { process.stdout.write(err.code || 'ERR'); });`],
      { cwd: consumerDir, encoding: 'utf-8' }
    );
    expect(blockedRes.status).toBe(0);
    expect(blockedRes.stdout).toBe('ERR_PACKAGE_PATH_NOT_EXPORTED');

    // Verify TypeScript types resolve cleanly under NodeNext
    const tsFile = path.join(consumerDir, 'check.ts');
    fs.writeFileSync(
      tsFile,
      [
        `import { selectTaskFiles, ALGORITHM_VERSION, type ValidatedFile, type SelectionResult } from 'codewinnow';`,
        `const files: ValidatedFile[] = [];`,
        `const res: SelectionResult = selectTaskFiles(files, 'example task', { maxOutputTokens: 1000 });`,
        `export const version: string = ALGORITHM_VERSION;`,
        `export const count: number = res.selectedFiles.length;`,
        '',
      ].join('\n')
    );

    const tsconfigFile = path.join(consumerDir, 'tsconfig.json');
    fs.writeFileSync(
      tsconfigFile,
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            strict: true,
            noEmit: true,
            skipLibCheck: true,
          },
          include: ['check.ts'],
        },
        null,
        2
      )
    );

    const tscRes = spawnSync(tscBin, ['-p', tsconfigFile], {
      cwd: consumerDir,
      encoding: 'utf-8',
    });
    expect(tscRes.status, tscRes.stdout + tscRes.stderr).toBe(0);
  });
});
