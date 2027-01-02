import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync, spawnSync } from 'child_process';
import { getFiles, readFiles, readFileInfo } from './file-utils.js';
import { loadConfigFile, resolveConfinedConfigManifestPath } from './config.js';
import { SkippedFile } from './types.js';

describe('Security Boundaries (B-04 & B-05)', () => {
  const projectRoot = path.resolve(__dirname, '..');
  const cliPath = path.resolve(projectRoot, 'dist/cli.mjs');
  let baseDir: string;
  let repoDir: string;
  let outsideDir: string;

  beforeEach(() => {
    if (!fs.existsSync(cliPath)) {
      execSync('npm run build', { cwd: projectRoot, stdio: 'pipe' });
    }
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-sec-'));
    repoDir = path.join(baseDir, 'repo');
    outsideDir = path.join(baseDir, 'outside');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const ok = true;\n');
  });

  afterEach(() => {
    if (baseDir && fs.existsSync(baseDir)) {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  describe('B-04: config-supplied manifest path confinement & dry-run no-write', () => {
    it('rejects parent-directory traversal (../../escape.json) in repo config', () => {
      const target = path.join(baseDir, 'escape.json');
      fs.writeFileSync(
        path.join(repoDir, '.codewinnow.json'),
        JSON.stringify({ manifest: '../escape.json' })
      );

      expect(() => loadConfigFile(repoDir)).toThrow(/escapes the target directory/i);

      const res = spawnSync(process.execPath, [cliPath, repoDir, '-o', path.join(repoDir, 'out.md')], {
        cwd: baseDir,
        encoding: 'utf-8',
      });
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(/escapes the target directory/i);
      expect(fs.existsSync(target)).toBe(false);
    });

    it('rejects absolute paths and home-relative (~) paths in repo config', () => {
      const absTarget = path.join(outsideDir, 'abs-manifest.json');
      fs.writeFileSync(
        path.join(repoDir, '.codewinnow.json'),
        JSON.stringify({ manifest: absTarget })
      );
      expect(() => loadConfigFile(repoDir)).toThrow(/absolute paths are not allowed/i);

      const resAbs = spawnSync(process.execPath, [cliPath, repoDir, '--dry-run'], {
        cwd: baseDir,
        encoding: 'utf-8',
      });
      expect(resAbs.status).toBe(1);
      expect(fs.existsSync(absTarget)).toBe(false);

      fs.writeFileSync(
        path.join(repoDir, '.codewinnow.json'),
        JSON.stringify({ manifest: '~/.codewinnow-evil-manifest.json' })
      );
      expect(() => loadConfigFile(repoDir)).toThrow(/home-relative paths are not allowed/i);
      expect(() => resolveConfinedConfigManifestPath('~', repoDir, '.codewinnow.json')).toThrow(/home-relative/i);
    });

    it('rejects symlinked directory and symlinked file escapes in repo config', () => {
      fs.symlinkSync(outsideDir, path.join(repoDir, 'sym-out'), 'dir');
      fs.writeFileSync(
        path.join(repoDir, '.codewinnow.json'),
        JSON.stringify({ manifest: 'sym-out/evil.json' })
      );
      expect(() => loadConfigFile(repoDir)).toThrow(/escapes the target directory via symlink/i);
      const resDir = spawnSync(process.execPath, [cliPath, repoDir, '-o', path.join(repoDir, 'out.md')], {
        cwd: baseDir,
        encoding: 'utf-8',
      });
      expect(resDir.status).toBe(1);
      expect(fs.existsSync(path.join(outsideDir, 'evil.json'))).toBe(false);

      // Dangling symlink manifest file pointing outside root
      fs.symlinkSync(path.join(outsideDir, 'dangling.json'), path.join(repoDir, 'dangling-manifest.json'));
      fs.writeFileSync(
        path.join(repoDir, '.codewinnow.json'),
        JSON.stringify({ manifest: 'dangling-manifest.json' })
      );
      expect(() => loadConfigFile(repoDir)).toThrow(/symlink manifest targets are not allowed/i);
      const resFile = spawnSync(process.execPath, [cliPath, repoDir, '-o', path.join(repoDir, 'out.md')], {
        cwd: baseDir,
        encoding: 'utf-8',
      });
      expect(resFile.status).toBe(1);
      expect(fs.existsSync(path.join(outsideDir, 'dangling.json'))).toBe(false);
    });

    it('never writes a manifest file during --dry-run (config or CLI flag)', () => {
      const configManifest = path.join(repoDir, 'cfg-manifest.json');
      const cliManifest = path.join(outsideDir, 'cli-dry-manifest.json');
      fs.writeFileSync(
        path.join(repoDir, '.codewinnow.json'),
        JSON.stringify({ manifest: 'cfg-manifest.json' })
      );

      const resCfg = spawnSync(process.execPath, [cliPath, repoDir, '--dry-run'], {
        cwd: outsideDir,
        encoding: 'utf-8',
      });
      expect(resCfg.status).toBe(0);
      expect(fs.existsSync(configManifest)).toBe(false);
      expect(fs.existsSync(path.join(outsideDir, 'cfg-manifest.json'))).toBe(false);

      const resCli = spawnSync(
        process.execPath,
        [cliPath, repoDir, '--dry-run', '--manifest', cliManifest],
        { cwd: outsideDir, encoding: 'utf-8' }
      );
      expect(resCli.status).toBe(0);
      expect(fs.existsSync(cliManifest)).toBe(false);
    });

    it('allows explicit CLI --manifest outside root and valid in-root config manifest during export', () => {
      const cliManifest = path.join(outsideDir, 'explicit-cli-manifest.json');
      const outFile = path.join(outsideDir, 'out.md');

      const resCli = spawnSync(
        process.execPath,
        [cliPath, repoDir, '-o', outFile, '--manifest', cliManifest],
        { cwd: baseDir, encoding: 'utf-8' }
      );
      expect(resCli.status).toBe(0);
      expect(fs.existsSync(cliManifest)).toBe(true);

      // Valid in-root config manifest resolves against repoDir, not caller cwd
      const nestedDir = path.join(repoDir, 'reports');
      fs.mkdirSync(nestedDir, { recursive: true });
      fs.writeFileSync(
        path.join(repoDir, '.codewinnow.json'),
        JSON.stringify({ manifest: 'reports/manifest.json' })
      );
      const resCfg = spawnSync(
        process.execPath,
        [cliPath, repoDir, '-o', path.join(outsideDir, 'out2.md')],
        { cwd: outsideDir, encoding: 'utf-8' }
      );
      expect(resCfg.status).toBe(0);
      expect(fs.existsSync(path.join(nestedDir, 'manifest.json'))).toBe(true);
      expect(fs.existsSync(path.join(outsideDir, 'reports', 'manifest.json'))).toBe(false);
    });
  });

  describe('B-05: realpath sensitive-path checks in getFiles and readFiles', () => {
    it('excludes in-root symlink aliases pointing to .env and id_rsa while keeping legitimate symlinks', async () => {
      fs.writeFileSync(path.join(repoDir, '.env'), 'DATABASE_PASSWORD=supersecretpassword\n');
      fs.mkdirSync(path.join(repoDir, 'keys'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'keys', 'id_rsa'), 'NOT-A-STANDARD-KEY-PREFIX-SECRET\n');
      fs.symlinkSync(path.join(repoDir, '.env'), path.join(repoDir, 'config-alias.txt'));
      fs.symlinkSync(path.join(repoDir, 'keys', 'id_rsa'), path.join(repoDir, 'notes-alias.txt'));
      fs.symlinkSync(path.join(repoDir, 'app.ts'), path.join(repoDir, 'app-alias.ts'));

      const skipped: SkippedFile[] = [];
      const files = await getFiles(repoDir, [], true, 10 * 1024 * 1024, skipped);
      const paths = files.map(f => f.relativePath);

      expect(paths).toContain('app.ts');
      expect(paths).toContain('app-alias.ts');
      expect(paths).not.toContain('.env');
      expect(paths).not.toContain('keys/id_rsa');
      expect(paths).not.toContain('config-alias.txt');
      expect(paths).not.toContain('notes-alias.txt');

      expect(skipped).toContainEqual({ path: 'config-alias.txt', reason: 'sensitive-file' });
      expect(skipped).toContainEqual({ path: 'notes-alias.txt', reason: 'sensitive-file' });
    });

    it('skips direct sensitive paths, symlink aliases to sensitive files, and oversized files in readFiles', async () => {
      fs.writeFileSync(path.join(repoDir, '.env'), 'DATABASE_PASSWORD=supersecretpassword\n');
      fs.symlinkSync(path.join(repoDir, '.env'), path.join(repoDir, 'env-alias.txt'));
      fs.symlinkSync(path.join(repoDir, 'app.ts'), path.join(repoDir, 'app-alias.ts'));
      fs.writeFileSync(path.join(repoDir, 'big.txt'), 'a'.repeat(2048));

      const skipped: SkippedFile[] = [];
      const infos = await readFiles(
        repoDir,
        ['.env', 'env-alias.txt', 'big.txt', 'app-alias.ts'],
        skipped,
        1024
      );

      expect(infos.map(i => i.path)).toEqual(['app-alias.ts']);
      expect(skipped).toContainEqual({ path: '.env', reason: 'sensitive-file' });
      expect(skipped).toContainEqual({ path: 'env-alias.txt', reason: 'sensitive-file' });
      expect(skipped).toContainEqual({ path: 'big.txt', reason: 'file-too-large' });

      const singleSkipped: SkippedFile[] = [];
      const single = await readFileInfo(repoDir, '.env', singleSkipped);
      expect(single).toBeNull();
      expect(singleSkipped).toContainEqual({ path: '.env', reason: 'sensitive-file' });
    });
  });
});
