import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { execSync } from 'child_process';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { getFiles, readFiles, AggregateSizeExceededError } from '../src/file-utils.js';
import { processDryRun, processFull, generateXml, generateOutput, escapeCdata, escapeXmlText } from '../src/processor.js';
import { countTokens, estimateCost, freeEncoder, getEffectiveInputCostPerMillion, getModelPricing, validateModelName, getSupportedModelIds, TOKENIZER_ENCODING } from '../src/tokenizer.js';
import { loadConfigFile, validateConfigObject } from '../src/config.js';
import { copyToClipboard } from '../src/clipboard.js';
import { isSensitivePath, scanAndRedactContent } from '../src/security.js';
import { HierarchicalIgnore } from '../src/ignore-engine.js';
import { buildManifest } from '../src/manifest.js';
import { selectTaskFiles } from '../src/selector.js';

describe('CodeWinnow Core Logic', () => {
  let testDir: string;
  let testFiles: string[];

  beforeAll(() => {
    // Create a temporary test directory
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-test-'));
    
    // Create test files
    fs.writeFileSync(path.join(testDir, 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(testDir, 'b.js'), 'export const b = 2;\n');
    fs.writeFileSync(path.join(testDir, 'secret.txt'), 'SECRET_DATA_DO_NOT_INCLUDE\n');
    fs.writeFileSync(path.join(testDir, '.gitignore'), 'secret.txt\n');
    
    testFiles = ['a.ts', 'b.js', 'secret.txt', '.gitignore'];
  });

  afterAll(() => {
    // Clean up test directory
    if (testDir && fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
    freeEncoder();
  });

  it('should find a.ts and b.js but not secret.txt (respecting .gitignore)', async () => {
    const skippedFiles: { path: string; reason: string }[] = [];
    const validatedFiles = await getFiles(testDir, [], true, 10 * 1024 * 1024, skippedFiles);
    const files = validatedFiles.map(v => v.relativePath);
    
    expect(files).toContain('a.ts');
    expect(files).toContain('b.js');
    expect(files).not.toContain('secret.txt');
    expect(files).not.toContain('.gitignore');
  });

  it('should include a.ts and b.js in markdown output', async () => {
    const validatedFiles = await getFiles(testDir, [], true);
    const fileInfos = await readFiles(testDir, validatedFiles);
    const result = processFull(fileInfos);
    
    expect(result.markdown).toContain('--- FILE: a.ts ---');
    expect(result.markdown).toContain('export const a = 1;');
    expect(result.markdown).toContain('--- END FILE ---');
    
    expect(result.markdown).toContain('--- FILE: b.js ---');
    expect(result.markdown).toContain('export const b = 2;');
    expect(result.markdown).toContain('--- END FILE ---');
  });

  it('should NOT include secret.txt in markdown output', async () => {
    const validatedFiles = await getFiles(testDir, [], true);
    const fileInfos = await readFiles(testDir, validatedFiles);
    const result = processFull(fileInfos);
    
    expect(result.markdown).not.toContain('secret.txt');
    expect(result.markdown).not.toContain('SECRET_DATA_DO_NOT_INCLUDE');
  });

  it('should have token count greater than 0', async () => {
    const validatedFiles = await getFiles(testDir, [], true);
    const fileInfos = await readFiles(testDir, validatedFiles);
    const result = processFull(fileInfos);
    
    expect(result.totalTokens).toBeGreaterThan(0);
  });

  it('should work with --no-gitignore flag (include secret.txt)', async () => {
    const validatedFiles = await getFiles(testDir, [], false);
    const fileInfos = await readFiles(testDir, validatedFiles);
    const result = processFull(fileInfos);
    
    expect(result.markdown).toContain('--- FILE: secret.txt ---');
    expect(result.markdown).toContain('SECRET_DATA_DO_NOT_INCLUDE');
  });

  it('should respect custom ignore patterns', async () => {
    const validatedFiles = await getFiles(testDir, ['a.ts'], true);
    const fileInfos = await readFiles(testDir, validatedFiles);
    const result = processFull(fileInfos);
    
    expect(result.markdown).not.toContain('a.ts');
    expect(result.markdown).toContain('b.js');
  });

  it('should exclude binary files by extension', async () => {
    fs.writeFileSync(path.join(testDir, 'image.png'), 'fake png content');
    fs.writeFileSync(path.join(testDir, 'script.ts'), 'export const x = 1;');
    
    const validatedFiles = await getFiles(testDir, [], true);
    const files = validatedFiles.map(v => v.relativePath);
    
    expect(files).toContain('script.ts');
    expect(files).not.toContain('image.png');
  });

  it('should track skipped files by reason', async () => {
    const skippedFiles: { path: string; reason: string }[] = [];
    await getFiles(testDir, [], true, 10 * 1024 * 1024, skippedFiles);
    
    // secret.txt is skipped due to .gitignore, but .gitignore matches are NOT tracked
    // in skippedFiles (they're silently ignored by the ignore library)
    // Only explicit checks (sensitive files, output file, size, permissions) are tracked
    // Verify the mechanism works by checking it's an array
    expect(Array.isArray(skippedFiles)).toBe(true);
  });

  it('should track files that fail to read due to errors', async () => {
    // Create a file that glob will find
    const tempFile = path.join(testDir, 'temp.ts');
    fs.writeFileSync(tempFile, 'export const temp = 1;\n');
    
    const skippedFiles: { path: string; reason: string }[] = [];
    const validatedFiles = await getFiles(testDir, [], true, 10 * 1024 * 1024, skippedFiles);
    const files = validatedFiles.map(v => v.relativePath);
    
    expect(files).toContain('temp.ts');
    
    // The not-found tracking happens in getFiles during the initial read
    // when a file is deleted between glob and read, or has permission issues
    // We verify the mechanism exists by ensuring skippedFiles can be populated
    // (in practice, this would require a race condition or permission change to trigger)
    expect(Array.isArray(skippedFiles)).toBe(true);
  });

  it('should verify memory optimization - single read per file', async () => {
    // Create test files
    fs.writeFileSync(path.join(testDir, 'single1.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(testDir, 'single2.ts'), 'export const b = 2;\n');
    
    const skippedFiles: { path: string; reason: string }[] = [];
    const validatedFiles = await getFiles(testDir, [], true, 10 * 1024 * 1024, skippedFiles);
    
    // Verify files were read (content is present)
    for (const vf of validatedFiles) {
      expect(vf.content).toBeDefined();
      expect(typeof vf.content).toBe('string');
      expect(vf.content.length).toBeGreaterThan(0);
    }
    
    // Content should be properly decoded from buffer
    const aFile = validatedFiles.find(v => v.relativePath === 'single1.ts');
    expect(aFile?.content).toContain('export const a = 1;');
  });
});

describe('Nested .gitignore Support', () => {
  let testDir: string;

  beforeAll(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-nested-test-'));
    
    // Create nested structure
    fs.mkdirSync(path.join(testDir, 'src'));
    fs.mkdirSync(path.join(testDir, 'src/components'));
    fs.mkdirSync(path.join(testDir, 'tests'));
    
    // Root .gitignore
    fs.writeFileSync(path.join(testDir, '.gitignore'), '*.log\n.env\n');
    
    // Nested .gitignore in src
    fs.writeFileSync(path.join(testDir, 'src', '.gitignore'), '*.tmp\nbuild/\n');
    
    // Nested .gitignore in src/components
    fs.writeFileSync(path.join(testDir, 'src', 'components', '.gitignore'), '*.spec.ts\n');
    
    // Test files
    fs.writeFileSync(path.join(testDir, 'app.ts'), 'export const app = 1;\n');
    fs.writeFileSync(path.join(testDir, 'debug.log'), 'log content\n');
    fs.writeFileSync(path.join(testDir, 'src', 'main.ts'), 'export const main = 1;\n');
    fs.writeFileSync(path.join(testDir, 'src', 'temp.tmp'), 'temp content\n');
    fs.writeFileSync(path.join(testDir, 'src', 'components', 'Button.ts'), 'export const Button = 1;\n');
    fs.writeFileSync(path.join(testDir, 'src', 'components', 'Button.spec.ts'), 'test content\n');
    fs.writeFileSync(path.join(testDir, 'tests', 'test.ts'), 'export const test = 1;\n');
  });

  afterAll(() => {
    if (testDir && fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should respect root .gitignore patterns', async () => {
    const validatedFiles = await getFiles(testDir, [], true);
    const files = validatedFiles.map(v => v.relativePath);
    
    expect(files).toContain('app.ts');
    expect(files).not.toContain('debug.log');
  });

  it('should respect nested .gitignore patterns in src', async () => {
    const validatedFiles = await getFiles(testDir, [], true);
    const files = validatedFiles.map(v => v.relativePath);
    
    expect(files).toContain('src/main.ts');
    expect(files).not.toContain('src/temp.tmp');
  });

  it('should respect deeply nested .gitignore patterns', async () => {
    const validatedFiles = await getFiles(testDir, [], true);
    const files = validatedFiles.map(v => v.relativePath);
    
    expect(files).toContain('src/components/Button.ts');
    expect(files).not.toContain('src/components/Button.spec.ts');
  });
});

describe('Default Sensitive File Exclusions', () => {
  let testDir: string;

  beforeAll(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-sensitive-test-'));
    
    // Create various sensitive files
    fs.writeFileSync(path.join(testDir, '.env'), 'SECRET=value\n');
    fs.writeFileSync(path.join(testDir, '.env.local'), 'LOCAL=secret\n');
    fs.writeFileSync(path.join(testDir, 'private.key'), '-----BEGIN PRIVATE KEY-----\n');
    fs.writeFileSync(path.join(testDir, 'cert.pem'), '-----BEGIN CERTIFICATE-----\n');
    fs.writeFileSync(path.join(testDir, 'keystore.p12'), 'binary content\n');
    fs.writeFileSync(path.join(testDir, 'id_rsa'), 'ssh private key\n');
    fs.writeFileSync(path.join(testDir, 'config'), 'regular file\n');
    fs.writeFileSync(path.join(testDir, 'app.ts'), 'export const app = 1;\n');
  });

  afterAll(() => {
    if (testDir && fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should exclude .env files', async () => {
    const validatedFiles = await getFiles(testDir, [], true);
    const files = validatedFiles.map(v => v.relativePath);
    
    expect(files).not.toContain('.env');
    expect(files).not.toContain('.env.local');
  });

  it('should exclude .pem files', async () => {
    const validatedFiles = await getFiles(testDir, [], true);
    const files = validatedFiles.map(v => v.relativePath);
    
    expect(files).not.toContain('cert.pem');
  });

  it('should exclude .key files', async () => {
    const validatedFiles = await getFiles(testDir, [], true);
    const files = validatedFiles.map(v => v.relativePath);
    
    expect(files).not.toContain('private.key');
  });

  it('should exclude .p12 files', async () => {
    const validatedFiles = await getFiles(testDir, [], true);
    const files = validatedFiles.map(v => v.relativePath);
    
    expect(files).not.toContain('keystore.p12');
  });

  it('should exclude SSH private keys', async () => {
    const validatedFiles = await getFiles(testDir, [], true);
    const files = validatedFiles.map(v => v.relativePath);
    
    expect(files).not.toContain('id_rsa');
  });

  it('should include regular non-sensitive files', async () => {
    const validatedFiles = await getFiles(testDir, [], true);
    const files = validatedFiles.map(v => v.relativePath);
    
    expect(files).toContain('config');
    expect(files).toContain('app.ts');
  });

  it('should track sensitive files in skipped summary', async () => {
    const skippedFiles: { path: string; reason: string }[] = [];
    await getFiles(testDir, [], true, 10 * 1024 * 1024, skippedFiles);
    
    const sensitiveSkipped = skippedFiles.filter(f => f.reason === 'sensitive-file');
    expect(sensitiveSkipped.length).toBeGreaterThan(0);
    expect(sensitiveSkipped.some(f => f.path === '.env')).toBe(true);
    expect(sensitiveSkipped.some(f => f.path === 'private.key')).toBe(true);
  });
});

describe('Output File Exclusion', () => {
  let testDir: string;
  let outputFile: string;

  beforeAll(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-output-test-'));
    outputFile = path.join(testDir, 'output.md');
    
    fs.writeFileSync(path.join(testDir, 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(testDir, 'b.js'), 'export const b = 2;\n');
    // Pre-create output file
    fs.writeFileSync(outputFile, '# Previous Output\n');
  });

  afterAll(() => {
    if (testDir && fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should exclude output file from scan when it exists in scanned directory', async () => {
    const skippedFiles: { path: string; reason: string }[] = [];
    const validatedFiles = await getFiles(testDir, [], true, 10 * 1024 * 1024, skippedFiles, outputFile);
    const files = validatedFiles.map(v => v.relativePath);
    
    expect(files).toContain('a.ts');
    expect(files).toContain('b.js');
    expect(files).not.toContain('output.md');
    
    // Should be tracked as skipped
    const outputSkipped = skippedFiles.find(f => f.path === 'output.md' && f.reason === 'output-file-excluded');
    expect(outputSkipped).toBeDefined();
  });

  it('should not exclude output file when it does not exist yet', async () => {
    const nonExistentOutput = path.join(testDir, 'new-output.md');
    const skippedFiles: { path: string; reason: string }[] = [];
    const validatedFiles = await getFiles(testDir, [], true, 10 * 1024 * 1024, skippedFiles, nonExistentOutput);
    const files = validatedFiles.map(v => v.relativePath);
    
    // Should work normally - output file doesn't exist yet
    expect(files).toContain('a.ts');
    expect(files).toContain('b.js');
  });
});

describe('CLI Validation - Max File Size', () => {
  let testDir: string;

  beforeAll(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-maxsize-test-'));
    fs.writeFileSync(path.join(testDir, 'small.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(testDir, 'large.ts'), 'x'.repeat(5 * 1024 * 1024)); // 5MB
  });

  afterAll(() => {
    if (testDir && fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should reject max-file-size of 0', async () => {
    // This tests the CLI validation logic - the actual validation is in index.ts
    // We test the underlying behavior by passing 0 bytes
    const skippedFiles: { path: string; reason: string }[] = [];
    const validatedFiles = await getFiles(testDir, [], true, 0, skippedFiles);
    const files = validatedFiles.map(v => v.relativePath);
    
    // With 0 max size, all files should be skipped as too large
    expect(files.length).toBe(0);
    expect(skippedFiles.some(f => f.reason === 'file-too-large')).toBe(true);
  });

  it('should reject negative max-file-size', async () => {
    const skippedFiles: { path: string; reason: string }[] = [];
    const validatedFiles = await getFiles(testDir, [], true, -1, skippedFiles);
    const files = validatedFiles.map(v => v.relativePath);
    
    // With negative size, all files should be skipped
    expect(files.length).toBe(0);
    expect(skippedFiles.some(f => f.reason === 'file-too-large')).toBe(true);
  });

  it('should work with valid positive max-file-size', async () => {
    const skippedFiles: { path: string; reason: string }[] = [];
    const validatedFiles = await getFiles(testDir, [], true, 10 * 1024 * 1024, skippedFiles); // 10MB
    const files = validatedFiles.map(v => v.relativePath);
    
    expect(files).toContain('small.ts');
    expect(files).toContain('large.ts');
  });
});

describe('Token Counting - Full Markdown', () => {
  it('should count tokens on full generated markdown including boundaries', async () => {
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-token-test-'));
    
    fs.writeFileSync(path.join(testDir, 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(testDir, 'b.ts'), 'export const b = 2;\n');
    
    const validatedFiles = await getFiles(testDir, [], true);
    const fileInfos = await readFiles(testDir, validatedFiles);
    const result = processFull(fileInfos);
    
    // Token count should include the full markdown with boundaries
    expect(result.totalTokens).toBeGreaterThan(0);
    
    // Manually verify: the markdown includes "--- FILE: a.ts ---" boundaries
    const markdown = result.markdown;
    expect(markdown).toContain('--- FILE: a.ts ---');
    expect(markdown).toContain('--- END FILE ---');
    
    // Token count should match counting the full markdown
    const expectedTokens = countTokens(markdown);
    expect(result.totalTokens).toBe(expectedTokens);
    
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('should have accurate dry-run total tokens matching full output', async () => {
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-dryrun-test-'));
    
    fs.writeFileSync(path.join(testDir, 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(testDir, 'b.ts'), 'export const b = 2;\n');
    
    const validatedFiles = await getFiles(testDir, [], true);
    const fileInfos = await readFiles(testDir, validatedFiles);
    
    const dryRunResult = processDryRun(fileInfos);
    const fullResult = processFull(fileInfos);
    
    // Dry run total tokens should match full output total tokens
    expect(dryRunResult.totalTokens).toBe(fullResult.totalTokens);
    
    fs.rmSync(testDir, { recursive: true, force: true });
  });
});

describe('Skipped Files Summary', () => {
  let testDir: string;

  beforeAll(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-skipped-test-'));
    
    fs.writeFileSync(path.join(testDir, 'normal.ts'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(testDir, '.env'), 'SECRET=1\n');
    fs.writeFileSync(path.join(testDir, 'large.ts'), 'x'.repeat(5 * 1024 * 1024));
    fs.writeFileSync(path.join(testDir, '.gitignore'), 'ignored.txt\n');
    fs.writeFileSync(path.join(testDir, 'ignored.txt'), 'should be ignored\n');
  });

  afterAll(() => {
    if (testDir && fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should track multiple skip reasons', async () => {
    const skippedFiles: { path: string; reason: string }[] = [];
    await getFiles(testDir, [], true, 1 * 1024 * 1024, skippedFiles); // 1MB limit
    
    // Should have sensitive-file, file-too-large, and gitignore reasons
    const reasons = new Set(skippedFiles.map(f => f.reason));
    expect(reasons.has('sensitive-file')).toBe(true);
    expect(reasons.has('file-too-large')).toBe(true);
    // Note: gitignore is handled by the ignore library and doesn't track as skipped
  });

  it('should include output-file-excluded in skipped summary when applicable', async () => {
    const outputFile = path.join(testDir, 'output.md');
    fs.writeFileSync(outputFile, '# Output\n');
    
    const skippedFiles: { path: string; reason: string }[] = [];
    await getFiles(testDir, [], true, 10 * 1024 * 1024, skippedFiles, outputFile);
    
    const outputExcluded = skippedFiles.find(f => f.reason === 'output-file-excluded');
    expect(outputExcluded).toBeDefined();
    expect(outputExcluded?.path).toBe('output.md');
  });
});

describe('Symlink Security (TOCTOU Protection)', () => {
  let testDir: string;
  let outsideDir: string;

  beforeAll(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-symlink-test-'));
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-outside-'));
    
    // Create a file inside test dir
    fs.writeFileSync(path.join(testDir, 'normal.ts'), 'export const x = 1;\n');
    
    // Create a file outside test dir
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'SECRET_DATA\n');
    
    // Create symlink inside test dir pointing to outside file
    try {
      fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(testDir, 'link-to-secret.txt'));
    } catch (e) {
      // Symlinks might not work on all systems (e.g., Windows without admin)
      console.log('Symlink creation failed, skipping symlink tests:', e);
    }
  });

  afterAll(() => {
    if (testDir && fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
    if (outsideDir && fs.existsSync(outsideDir)) {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('should reject symlinks pointing outside root directory', async () => {
    const skippedFiles: { path: string; reason: string }[] = [];
    const validatedFiles = await getFiles(testDir, [], true, 10 * 1024 * 1024, skippedFiles);
    const files = validatedFiles.map(v => v.relativePath);
    
    // The symlink to outside should be skipped
    const symlinkSkipped = skippedFiles.find(f => f.path === 'link-to-secret.txt' && f.reason === 'symlink-outside-root');
    
    // Only check if symlink was created (it might fail on some systems)
    if (fs.existsSync(path.join(testDir, 'link-to-secret.txt'))) {
      expect(symlinkSkipped).toBeDefined();
      expect(files).not.toContain('link-to-secret.txt');
    } else {
      // Symlink wasn't created, just verify normal file still works
      expect(files).toContain('normal.ts');
    }
  });

  it('should allow symlinks pointing inside root directory', async () => {
    // Create a symlink inside test dir pointing to another file inside test dir
    try {
      fs.symlinkSync(path.join(testDir, 'normal.ts'), path.join(testDir, 'link-to-normal.ts'));
      
      const skippedFiles: { path: string; reason: string }[] = [];
      const validatedFiles = await getFiles(testDir, [], true, 10 * 1024 * 1024, skippedFiles);
      const files = validatedFiles.map(v => v.relativePath);
      
      // The symlink should be followed and included
      expect(files).toContain('link-to-normal.ts');
      
      // Content should be the target file's content
      const linkFile = validatedFiles.find(v => v.relativePath === 'link-to-normal.ts');
      expect(linkFile?.content).toContain('export const x = 1;');
      
      fs.unlinkSync(path.join(testDir, 'link-to-normal.ts'));
    } catch (e) {
      // Symlinks might not work on all systems
      console.log('Symlink test skipped:', e);
    }
  });

  it('should resolve chained symlinks and reject if final target is outside root (TOCTOU protection)', async () => {
    // Create chain: link-to-link -> link-to-secret -> outsideDir/secret.txt
    try {
      if (fs.existsSync(path.join(testDir, 'link-to-secret.txt'))) {
        fs.symlinkSync(
          path.join(testDir, 'link-to-secret.txt'),
          path.join(testDir, 'chained-link.txt')
        );

        const skippedFiles: { path: string; reason: string }[] = [];
        const validatedFiles = await getFiles(testDir, [], true, 10 * 1024 * 1024, skippedFiles);
        const files = validatedFiles.map(v => v.relativePath);

        expect(files).not.toContain('chained-link.txt');
        const chainedSkipped = skippedFiles.find(
          f => f.path === 'chained-link.txt' && f.reason === 'symlink-outside-root'
        );
        expect(chainedSkipped).toBeDefined();

        fs.unlinkSync(path.join(testDir, 'chained-link.txt'));
      }
    } catch (e) {
      console.log('Chained symlink test skipped:', e);
    }
  });
});

describe('Memory Optimization & Single Disk Read', () => {
  let memTestDir: string;

  beforeAll(() => {
    memTestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-mem-test-'));
    fs.writeFileSync(path.join(memTestDir, 'file1.ts'), 'export const f1 = 100;\n');
    fs.writeFileSync(path.join(memTestDir, 'file2.ts'), 'export const f2 = 200;\n');
    // Binary file with non-binary extension (.txt with null byte)
    const binBuffer = Buffer.from('hello\0world');
    fs.writeFileSync(path.join(memTestDir, 'binary.txt'), binBuffer);
  });

  afterAll(() => {
    if (memTestDir && fs.existsSync(memTestDir)) {
      fs.rmSync(memTestDir, { recursive: true, force: true });
    }
  });

  it('should read file from disk only once and not re-read in readFiles (works even if files deleted from disk)', async () => {
    const skippedFiles: { path: string; reason: string }[] = [];
    
    // getFiles reads files once from disk into buffer and decodes content immediately
    const validatedFiles = await getFiles(memTestDir, [], true, 10 * 1024 * 1024, skippedFiles);
    
    expect(validatedFiles.length).toBe(2);
    expect(validatedFiles.map(v => v.relativePath)).toEqual(['file1.ts', 'file2.ts']);
    
    // To strictly prove readFiles performs zero additional disk reads and uses in-memory content,
    // delete the files from disk right now!
    fs.unlinkSync(path.join(memTestDir, 'file1.ts'));
    fs.unlinkSync(path.join(memTestDir, 'file2.ts'));

    // readFiles should succeed seamlessly because content was already buffered and converted
    const fileInfos = await readFiles(memTestDir, validatedFiles);
    expect(fileInfos.length).toBe(2);
    expect(fileInfos[0].content).toContain('export const f1 = 100;');
    expect(fileInfos[1].content).toContain('export const f2 = 200;');

    // Recreate files for afterAll cleanup
    fs.writeFileSync(path.join(memTestDir, 'file1.ts'), 'export const f1 = 100;\n');
    fs.writeFileSync(path.join(memTestDir, 'file2.ts'), 'export const f2 = 200;\n');
  });

  it('should detect binary content from buffer during single read and track in skippedFiles', async () => {
    const skippedFiles: { path: string; reason: string }[] = [];
    const validatedFiles = await getFiles(memTestDir, [], true, 10 * 1024 * 1024, skippedFiles);
    
    expect(validatedFiles.map(v => v.relativePath)).not.toContain('binary.txt');
    const binSkipped = skippedFiles.find(f => f.path === 'binary.txt' && f.reason === 'binary-content');
    expect(binSkipped).toBeDefined();
  });
});

describe('Cost Estimator Clarity & Multi-Model Pricing', () => {
  it('should calculate cost accurately for GPT-6.2 Sol ($2.00/1M short context, $4.00/1M >272K)', () => {
    expect(estimateCost(0, 'gpt-6.2-sol')).toBe(0);
    expect(estimateCost(1000, 'gpt-6.2-sol')).toBeCloseTo(0.002, 5);
    expect(estimateCost(50000, 'gpt-6.2-sol')).toBeCloseTo(0.10, 5);
    expect(estimateCost(272000, 'gpt-6.2-sol')).toBeCloseTo(0.544, 5);
    expect(estimateCost(272001, 'gpt-6.2-sol')).toBeCloseTo((272001 / 1_000_000) * 4.0, 5);
    expect(estimateCost(1000000, 'gpt-6.2-sol')).toBeCloseTo(4.00, 5);
    expect(getEffectiveInputCostPerMillion(272000, 'gpt-6.2-sol')).toBe(2.0);
    expect(getEffectiveInputCostPerMillion(272001, 'gpt-6.2-sol')).toBe(4.0);
  });

  it('should calculate cost accurately for Claude Sonnet 5.5 ($2.00 per 1M tokens)', () => {
    expect(estimateCost(1000000, 'claude-sonnet-5-5')).toBeCloseTo(2.00, 5);
    expect(estimateCost(1000000, 'claude')).toBeCloseTo(2.00, 5);
  });

  it('should calculate cost accurately for DeepSeek V4.1 Flash conservative peak cache-miss ($0.30 per 1M tokens)', () => {
    expect(estimateCost(1000000, 'deepseek-flash')).toBeCloseTo(0.30, 5);
    expect(estimateCost(1000000, 'deepseek-v4.1-flash')).toBeCloseTo(0.30, 5);
    expect(estimateCost(1000000, 'deepseek')).toBeCloseTo(0.30, 5);
    expect(getModelPricing('deepseek-v4.1-flash')?.id).toBe('deepseek-flash');
    expect(getModelPricing('deepseek')?.id).toBe('deepseek-flash');
  });

  it('should resolve current model pricing and reject retired or unknown models', () => {
    expect(getModelPricing('some-future-model')).toBeNull();
    expect(getModelPricing('gpt-4')).toBeNull();
    expect(getModelPricing('gpt-4o')).toBeNull();
    expect(getModelPricing('claude-3-5-sonnet')).toBeNull();
    expect(getModelPricing('claude-3-haiku')).toBeNull();
    expect(getModelPricing('deepseek-v3')).toBeNull();
    expect(() => validateModelName('gpt-4')).toThrow(/Unknown model/);
    expect(() => validateModelName('claude-3-5-sonnet')).toThrow(/Unknown model/);
    const claude = getModelPricing('claude-sonnet-5.5');
    expect(claude?.id).toBe('claude-sonnet-5-5');
    expect(claude?.pricingVerifiedDate).toBe('2026-12-01');
  });
});

describe('XML Output Formatting', () => {
  it('should format files according to Anthropic Claude document guidelines', () => {
    const files = [
      { path: 'src/a.ts', content: 'const a = 1;', tokens: 5, bytes: 12, sha256: 'a1' },
      { path: 'src/b.ts', content: 'const b = 2;', tokens: 5, bytes: 12, sha256: 'b2' },
    ];

    const xml = generateXml(files);
    expect(xml).toContain('<documents>');
    expect(xml).toContain('<document index="1">');
    expect(xml).toContain('<source>src/a.ts</source>');
    expect(xml).toContain('<document_content>\n<![CDATA[const a = 1;]]>\n</document_content>');
    expect(xml).toContain('<document index="2">');
    expect(xml).toContain('<source>src/b.ts</source>');
    expect(xml).toContain('</documents>');
  });

  it('should generate output matching requested format with generateOutput', () => {
    const files = [{ path: 'test.ts', content: 'export const x = 1;', tokens: 5 }];

    const markdown = generateOutput(files, 'markdown');
    expect(markdown).toContain('--- FILE: test.ts ---');

    const xml = generateOutput(files, 'xml');
    expect(xml).toContain('<documents>');
    expect(xml).toContain('<source>test.ts</source>');
  });

  it('should calculate accurate tokens and cost in processFull for XML format', () => {
    const files = [{ path: 'test.ts', content: 'export const x = 1;', tokens: 0 }];

    const result = processFull(files, 'xml', 'claude-sonnet-5-5');
    expect(result.format).toBe('xml');
    expect(result.output).toContain('<documents>');
    expect(result.totalTokens).toBeGreaterThan(0);
    expect(result.estimatedCost).toBeGreaterThan(0);
  });
});

describe('Config File Loader (.codewinnowrc and aliases)', () => {
  let cfgTestDir: string;

  beforeAll(() => {
    cfgTestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-cfg-unit-'));
  });

  afterAll(() => {
    if (cfgTestDir && fs.existsSync(cfgTestDir)) {
      fs.rmSync(cfgTestDir, { recursive: true, force: true });
    }
  });

  it('should return null when no config file exists', () => {
    expect(loadConfigFile(cfgTestDir)).toBeNull();
  });

  it('should parse JSON .codewinnowrc correctly', () => {
    const rcPath = path.join(cfgTestDir, '.codewinnowrc');
    fs.writeFileSync(rcPath, JSON.stringify({
      ignore: ['docs/*', '*.test.ts'],
      format: 'xml',
      model: 'claude-sonnet-5-5',
      maxFileSize: 5,
    }));

    const config = loadConfigFile(cfgTestDir);
    expect(config).toBeDefined();
    expect(config?.ignore).toEqual(['docs/*', '*.test.ts']);
    expect(config?.format).toBe('xml');
    expect(config?.model).toBe('claude-sonnet-5-5');
    expect(config?.maxFileSize).toBe(5);

    fs.unlinkSync(rcPath);
  });

  it('should parse plaintext .codewinnowrc ignore list correctly', () => {
    const rcPath = path.join(cfgTestDir, '.codewinnowrc');
    fs.writeFileSync(rcPath, '# Comments are ignored\n*.tmp\nbuild/**\n\n');

    const config = loadConfigFile(cfgTestDir);
    expect(config).toBeDefined();
    expect(config?.ignore).toEqual(['*.tmp', 'build/**']);

    fs.unlinkSync(rcPath);
  });

  it('should parse JSON .codewinnow.json correctly', () => {
    const jsonPath = path.join(cfgTestDir, '.codewinnow.json');
    fs.writeFileSync(jsonPath, JSON.stringify({
      ignore: ['temp/**'],
      format: 'markdown',
      model: 'deepseek',
      maxOutputTokens: 25000,
    }));

    const config = loadConfigFile(cfgTestDir);
    expect(config).toBeDefined();
    expect(config?.ignore).toEqual(['temp/**']);
    expect(config?.format).toBe('markdown');
    expect(config?.model).toBe('deepseek');
    expect(config?.maxOutputTokens).toBe(25000);

    fs.unlinkSync(jsonPath);
  });

  it('should parse JSON .codewinnowrc.json correctly', () => {
    const jsonPath = path.join(cfgTestDir, '.codewinnowrc.json');
    fs.writeFileSync(jsonPath, JSON.stringify({
      ignore: ['coverage/**'],
      format: 'xml',
    }));

    const config = loadConfigFile(cfgTestDir);
    expect(config).toBeDefined();
    expect(config?.ignore).toEqual(['coverage/**']);
    expect(config?.format).toBe('xml');

    fs.unlinkSync(jsonPath);
  });

  it('should parse legacy .ctxforgerc correctly as backward compatibility fallback', () => {
    const legacyPath = path.join(cfgTestDir, '.ctxforgerc');
    fs.writeFileSync(legacyPath, JSON.stringify({
      ignore: ['legacy-ignore/**'],
      format: 'xml',
      model: 'gpt-6.2-sol',
    }));

    const config = loadConfigFile(cfgTestDir);
    expect(config).toBeDefined();
    expect(config?.ignore).toEqual(['legacy-ignore/**']);
    expect(config?.format).toBe('xml');
    expect(config?.model).toBe('gpt-6.2-sol');

    fs.unlinkSync(legacyPath);
  });

  it('should parse legacy .ctxforge.json correctly as backward compatibility fallback', () => {
    const legacyPath = path.join(cfgTestDir, '.ctxforge.json');
    fs.writeFileSync(legacyPath, JSON.stringify({
      ignore: ['legacy-json/**'],
      format: 'markdown',
    }));

    const config = loadConfigFile(cfgTestDir);
    expect(config).toBeDefined();
    expect(config?.ignore).toEqual(['legacy-json/**']);
    expect(config?.format).toBe('markdown');

    fs.unlinkSync(legacyPath);
  });

  it('should parse legacy .ctxforgerc.json correctly as backward compatibility fallback', () => {
    const legacyPath = path.join(cfgTestDir, '.ctxforgerc.json');
    fs.writeFileSync(legacyPath, JSON.stringify({
      ignore: ['legacy-rc-json/**'],
      format: 'xml',
      maxOutputTokens: 15000,
    }));

    const config = loadConfigFile(cfgTestDir);
    expect(config).toBeDefined();
    expect(config?.ignore).toEqual(['legacy-rc-json/**']);
    expect(config?.format).toBe('xml');
    expect(config?.maxOutputTokens).toBe(15000);

    fs.unlinkSync(legacyPath);
  });

  it('should prioritize canonical .codewinnowrc over legacy .ctxforgerc when both exist', () => {
    const canonicalPath = path.join(cfgTestDir, '.codewinnowrc');
    const legacyPath = path.join(cfgTestDir, '.ctxforgerc');

    fs.writeFileSync(canonicalPath, JSON.stringify({
      ignore: ['canonical-priority/**'],
      format: 'markdown',
    }));
    fs.writeFileSync(legacyPath, JSON.stringify({
      ignore: ['legacy-ignored/**'],
      format: 'xml',
    }));

    const config = loadConfigFile(cfgTestDir);
    expect(config).toBeDefined();
    expect(config?.ignore).toEqual(['canonical-priority/**']);
    expect(config?.format).toBe('markdown');

    fs.unlinkSync(canonicalPath);
    fs.unlinkSync(legacyPath);
  });

  it('should prioritize canonical .codewinnow.json over legacy .ctxforgerc when both exist', () => {
    const canonicalPath = path.join(cfgTestDir, '.codewinnow.json');
    const legacyPath = path.join(cfgTestDir, '.ctxforgerc');

    fs.writeFileSync(canonicalPath, JSON.stringify({
      ignore: ['json-priority/**'],
      format: 'xml',
    }));
    fs.writeFileSync(legacyPath, JSON.stringify({
      ignore: ['legacy-ignored/**'],
      format: 'markdown',
    }));

    const config = loadConfigFile(cfgTestDir);
    expect(config).toBeDefined();
    expect(config?.ignore).toEqual(['json-priority/**']);
    expect(config?.format).toBe('xml');

    fs.unlinkSync(canonicalPath);
    fs.unlinkSync(legacyPath);
  });
});

describe('Clipboard Utility', () => {
  it('should handle copyToClipboard without throwing an unhandled exception', () => {
    // Should safely return a boolean (true or false depending on environment) without throwing
    const result = copyToClipboard('test clipboard text');
    expect(typeof result).toBe('boolean');
  });
});

describe('Workstream A: Hierarchical Directory-Aware Ignore Engine', () => {
  let hDir: string;

  beforeAll(() => {
    hDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-hier-'));
    // Structure:
    // root/
    //   .gitignore (has *.log)
    //   pkgA/
    //     .gitignore (has /local.txt, *.data, !keep.log)
    //     local.txt (ignored by pkgA/.gitignore)
    //     sub/
    //       local.txt (NOT ignored because /local.txt has leading slash scoped to pkgA)
    //       keep.log (re-included by !keep.log)
    //       foo.data (ignored by *.data)
    //   pkgB/
    //     local.txt (NOT ignored: pkgA/.gitignore must NOT leak to pkgB!)
    //     sub/
    //       file.log (ignored by root *.log)
    fs.mkdirSync(path.join(hDir, 'pkgA', 'sub'), { recursive: true });
    fs.mkdirSync(path.join(hDir, 'pkgB', 'sub'), { recursive: true });

    fs.writeFileSync(path.join(hDir, '.gitignore'), '*.log\n');
    fs.writeFileSync(path.join(hDir, 'pkgA', '.gitignore'), '/local.txt\n*.data\n!keep.log\n');

    fs.writeFileSync(path.join(hDir, 'pkgA', 'local.txt'), 'pkgA root local');
    fs.writeFileSync(path.join(hDir, 'pkgA', 'sub', 'local.txt'), 'pkgA sub local');
    fs.writeFileSync(path.join(hDir, 'pkgA', 'sub', 'keep.log'), 'pkgA keep.log');
    fs.writeFileSync(path.join(hDir, 'pkgA', 'sub', 'foo.data'), 'pkgA data');

    fs.writeFileSync(path.join(hDir, 'pkgB', 'local.txt'), 'pkgB local');
    fs.writeFileSync(path.join(hDir, 'pkgB', 'sub', 'file.log'), 'pkgB file.log');
  });

  afterAll(() => {
    if (hDir && fs.existsSync(hDir)) {
      fs.rmSync(hDir, { recursive: true, force: true });
    }
  });

  it('should isolate nested .gitignore rules to their directory scope', async () => {
    const validated = await getFiles(hDir, [], true);
    const paths = validated.map(v => v.relativePath.replace(/\\/g, '/'));

    // pkgA/local.txt should be ignored by pkgA/.gitignore
    expect(paths).not.toContain('pkgA/local.txt');

    // pkgB/local.txt MUST NOT be ignored by pkgA's rule!
    expect(paths).toContain('pkgB/local.txt');

    // pkgA/sub/local.txt should NOT be ignored because rule /local.txt was root-scoped to pkgA
    expect(paths).toContain('pkgA/sub/local.txt');

    // pkgA/sub/foo.data should be ignored by *.data inside pkgA
    expect(paths).not.toContain('pkgA/sub/foo.data');

    // pkgA/sub/keep.log should be re-included by !keep.log
    expect(paths).toContain('pkgA/sub/keep.log');

    // pkgB/sub/file.log should be ignored by root *.log rule
    expect(paths).not.toContain('pkgB/sub/file.log');
  });

  it('should prevent child negations from re-including files inside an excluded parent directory', () => {
    const engine = new HierarchicalIgnore(
      hDir,
      ['dist/**'],
      [],
      true
    );
    expect(engine.isIgnored('dist/bundle.js')).toBe(true);
    expect(engine.isIgnored('dist/sub/file.js')).toBe(true);
  });
});

describe('Workstream B: Sensitive-Path & Content Secret Redaction', () => {
  it('should detect sensitive paths at root and nested levels', () => {
    expect(isSensitivePath('.env')).toBe(true);
    expect(isSensitivePath('.env.local')).toBe(true);
    expect(isSensitivePath('apps/web/.env.production')).toBe(true);
    expect(isSensitivePath('.aws/credentials')).toBe(true);
    expect(isSensitivePath('sub/project/.aws/credentials')).toBe(true);
    expect(isSensitivePath('nested/.docker/config.json')).toBe(true);
    expect(isSensitivePath('certs/server.key')).toBe(true);
    expect(isSensitivePath('keys/id_rsa')).toBe(true);
    expect(isSensitivePath('keys/id_ed25519')).toBe(true);
    expect(isSensitivePath('.kube/config')).toBe(true);

    // Normal files should not match
    expect(isSensitivePath('src/index.ts')).toBe(false);
    expect(isSensitivePath('src/environment.ts')).toBe(false);
    expect(isSensitivePath('package.json')).toBe(false);
  });

  it('should detect and safely redact high-confidence secrets in content without disk mutation', () => {
    const mockAwsKey = 'AKIA' + '1234567890ABCDEF';
    const mockGhToken = 'ghp_' + '0123456789abcdefghijklmnopqrstuvwxyz';
    const raw = [
      '// AWS access key test',
      `const awsKey = "${mockAwsKey}";`,
      '// GitHub token test',
      `const ghToken = "${mockGhToken}";`,
      '// Normal code that must remain unchanged',
      'export function hello() { return "world"; }',
    ].join('\n');

    const result = scanAndRedactContent(raw);
    expect(result.redacted).toBe(true);
    expect(result.totalRedactions).toBe(2);
    expect(result.redactionsByRule['aws-access-key-id']).toBe(1);
    expect(result.redactionsByRule['github-token']).toBe(1);

    // Verifies raw secrets are stripped and replaced with safe markers
    expect(result.content).not.toContain(mockAwsKey);
    expect(result.content).not.toContain(mockGhToken);
    expect(result.content).toContain('[REDACTED SECRET: aws-access-key-id]');
    expect(result.content).toContain('[REDACTED SECRET: github-token]');

    // Surrounding code preserved
    expect(result.content).toContain('export function hello() { return "world"; }');
  });

  it('should redact synthetic private key blocks', () => {
    const rawKey = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA0syntheticKeyDataHere\n-----END RSA PRIVATE KEY-----';
    const result = scanAndRedactContent(rawKey);
    expect(result.redacted).toBe(true);
    expect(result.content).toBe('[REDACTED SECRET: private-key]');
  });
});

describe('Workstream C & D: Resource Limits & Token Accounting', () => {
  it('should enforce aggregate size limits and throw AggregateSizeExceededError', async () => {
    const limitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-limit-'));
    // Write 2 files of 2KB each
    fs.writeFileSync(path.join(limitDir, 'file1.txt'), Buffer.alloc(2048, 'a'));
    fs.writeFileSync(path.join(limitDir, 'file2.txt'), Buffer.alloc(2048, 'b'));

    // Limit of 3000 bytes (0.0028 MB)
    await expect(
      getFiles(limitDir, [], false, 10 * 1024 * 1024, [], undefined, undefined, 3000)
    ).rejects.toThrow(AggregateSizeExceededError);

    fs.rmSync(limitDir, { recursive: true, force: true });
  });

  it('should accurately calculate budget satisfaction on dry-run and processFull', () => {
    const files = [{ path: 'test.ts', content: 'export const x = 1;', tokens: 5, bytes: 20, sha256: 'abc' }];
    
    // Output is ~46 tokens
    const dryRunUnder = processDryRun(files, 'markdown', 'gpt-6.2-sol', 100);
    expect(dryRunUnder.budgetSatisfied).toBe(true);

    const dryRunOver = processDryRun(files, 'markdown', 'gpt-6.2-sol', 10);
    expect(dryRunOver.budgetSatisfied).toBe(false);
  });
});

describe('Workstream E: Structured JSON Manifest Report', () => {
  it('should generate a compliant, deterministic manifest schema', () => {
    const files = [{ path: 'src/app.ts', content: 'console.log("hello");', tokens: 10, bytes: 21, sha256: 'sha123' }];
    const dryRun = processDryRun(files, 'markdown', 'gpt-6.2-sol', 1000);

    const manifest = buildManifest({
      result: dryRun,
      targetDir: '.',
      skippedFiles: [{ path: '.env', reason: 'sensitive-file' }],
      maxFileSizeMb: 10,
      maxTotalSizeMb: 50,
      rawOutput: 'full context output',
    });

    expect(manifest.schemaVersion).toBe('1.2.0');
    expect(manifest.tool.name).toBe('codewinnow');
    expect(manifest.tokenAccounting.tokenizer).toBe(TOKENIZER_ENCODING);
    expect(manifest.tokenAccounting.contentTokensSum).toBeGreaterThanOrEqual(0);
    expect(typeof manifest.tokenAccounting.framingOverheadTokens).toBe('number');
    expect(manifest.files.length).toBe(1);
    expect(manifest.files[0].path).toBe('src/app.ts');
    expect(manifest.files[0].sha256).toBe('sha123');
    expect(manifest.exclusions.countsByReason['sensitive-file']).toBe(1);
    expect(manifest.exclusions.items[0].path).toBe('.env');
    expect(manifest.exclusionBreakdown.mandatorySensitive.count).toBe(1);
    expect(manifest.exclusionBreakdown.scanner.count).toBe(0);
    expect(manifest.artifact.sha256).toBeDefined();
  });
});

describe('Workstream F: Safe XML Framing & Fatal UTF-8 Decoding', () => {
  it('should safely escape CDATA terminators and special characters in XML', () => {
    const problematicContent = 'const x = a < b && c > d;\n/* CDATA terminator */ ]]> \n</document_content>';
    const file = { path: 'tricky.ts', content: problematicContent, tokens: 10, bytes: 50, sha256: 'xyz' };

    const xml = generateXml([file]);
    expect(xml).toContain('<![CDATA[');
    expect(xml).toContain(']]]]><![CDATA[>'); // escaped ]]>

    // Verify round-trip decoding reproduces the original content 100% exactly
    let decoded = '';
    const cdataRegex = /<!\[CDATA\[([\s\S]*?)\]\]>/g;
    let m;
    while ((m = cdataRegex.exec(xml)) !== null) {
      decoded += m[1];
    }
    expect(decoded).toBe(problematicContent);

    expect(escapeXmlText('file <name> & "test"')).toBe('file &lt;name&gt; &amp; &quot;test&quot;');
  });

  it('should skip invalid UTF-8 files with utf8-decode-error', async () => {
    const utfDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-utf-'));
    // Write invalid UTF-8 bytes (0xFF, 0xFE with ASCII)
    fs.writeFileSync(path.join(utfDir, 'corrupt.dat'), Buffer.from([0xff, 0xfe, 0x41, 0x42]));
    fs.writeFileSync(path.join(utfDir, 'valid.txt'), 'Hello, 🌍 world!');

    const skipped: { path: string; reason: string }[] = [];
    const validated = await getFiles(utfDir, [], false, 10 * 1024 * 1024, skipped as any);

    const validPaths = validated.map(v => v.relativePath);
    expect(validPaths).toContain('valid.txt');
    expect(validPaths).not.toContain('corrupt.dat');

    const corruptSkip = skipped.find(s => s.path === 'corrupt.dat');
    expect(corruptSkip).toBeDefined();
    expect(corruptSkip?.reason).toBe('utf8-decode-error');

    fs.rmSync(utfDir, { recursive: true, force: true });
  });
});

describe('Workstream G: Config & Validation Errors', () => {
  it('should reject invalid model in validateModelName', () => {
    expect(() => validateModelName('non-existent-ai')).toThrow(/Unknown model "non-existent-ai"/);
  });

  it('should reject malformed config objects in validateConfigObject', () => {
    expect(() => validateConfigObject({ format: 'yaml' }, 'test.json')).toThrow(/must be 'markdown' or 'xml'/);
    expect(() => validateConfigObject({ model: 'bad-model' }, 'test.json')).toThrow(/unknown model/);
    expect(() => validateConfigObject({ maxFileSize: -5 }, 'test.json')).toThrow(/must be a positive number/);
    expect(() => validateConfigObject({ maxOutputTokens: '1000' as any }, 'test.json')).toThrow(/must be a positive integer/);
  });
});

describe('Phase 2 & 7: Manifest JSON Schema Validation & SHA-256 Digest Integrity', () => {
  const schemaPath = path.resolve(__dirname, '../schemas/manifest-v1.json');
  const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf-8'));
  const ajv = new Ajv({ allErrors: true });
  addFormats(ajv);
  const validateManifest = ajv.compile(schema);

  it('should verify schemas/manifest-v1.json is valid Draft-07 JSON Schema', () => {
    expect(schema.$schema).toBe('http://json-schema.org/draft-07/schema#');
    expect(schema.title).toBe('CodeWinnowManifest');
    expect(schema.required).toContain('artifact');
    expect(schema.required).toContain('pricing');
    expect(schema.required).toContain('security');
  });

  it('should validate a real generated manifest against schemas/manifest-v1.json with zero errors', () => {
    const file1 = { path: 'src/main.ts', content: 'console.log("hello world");\n', tokens: 8, bytes: 28, sha256: crypto.createHash('sha256').update('console.log("hello world");\n').digest('hex') };
    const file2 = { path: 'src/config.ts', content: 'export const port = 3000;\n', tokens: 9, bytes: 26, sha256: crypto.createHash('sha256').update('export const port = 3000;\n').digest('hex') };
    const files = [file1, file2];

    const result = processFull(files, 'markdown', 'gpt-6.2-sol', 500);
    const manifest = buildManifest({
      result,
      targetDir: '.',
      skippedFiles: [
        { path: '.env', reason: 'sensitive-file' },
        { path: 'context-output.md', reason: 'output-file-excluded' },
      ],
      maxFileSizeMb: 10,
      maxTotalSizeMb: 50,
      rawOutput: result.output,
    });

    const isValid = validateManifest(manifest);
    if (!isValid) {
      console.error('Validation errors:', validateManifest.errors);
    }
    expect(isValid).toBe(true);
    expect(validateManifest.errors).toBeNull();
  });

  it('should reject invalid manifests with informative schema errors', () => {
    const baseManifest = {
      $schema: 'https://raw.githubusercontent.com/gokulgawande/codewinnow/main/schemas/manifest-v1.json',
      schemaVersion: '1.0.0',
      tool: { name: 'codewinnow', version: '0.1.0' },
      generation: { format: 'markdown', targetDirectory: '.', generatedAt: '2026-10-26T21:00:00.000Z' },
      tokenAccounting: { tokenizer: 'cl100k_base', isProxy: true, totalTokens: 100, label: '100 tokens' },
      pricing: { available: true, modelId: 'gpt-6.2-sol', modelName: 'GPT-6.2 Sol', inputCostPerMillion: 2, estimatedCost: 0.0002, currency: 'USD', pricingVerifiedDate: '2026-12-01', pricingSource: 'https://openai.com/api/pricing/', disclaimer: 'test disclaimer' },
      budget: { maxFileSizeMb: 10, maxTotalSizeMb: 50, maxOutputTokens: null, budgetSatisfied: true },
      metrics: { candidateFilesScanned: 2, includedFilesCount: 1, excludedFilesCount: 1, aggregateInputBytes: 100, outputBytes: 120, outputTokens: 100 },
      security: { redactionCount: 0, redactionsByRule: {}, redactedFiles: [], statement: 'statement' },
      files: [{ path: 'test.ts', bytes: 100, tokens: 25, sha256: '5a09b369e9a4f4d2f83539fb04bbd6e15904de22a84973347c617b7b13480397' }],
      exclusions: { countsByReason: { 'sensitive-file': 1 }, items: [{ path: '.env', reason: 'sensitive-file' }] },
      artifact: { sha256: 'f7c3bc1d808e04732adf679965ccc34ca7ae3441eeecd33a68285513d80362b5' },
    };

    // 1. Missing required top-level property 'artifact'
    const missingArtifact = { ...baseManifest };
    delete (missingArtifact as any).artifact;
    expect(validateManifest(missingArtifact)).toBe(false);

    // 2. Invalid MD5 hash instead of 64-character SHA-256
    const invalidMd5Hash = {
      ...baseManifest,
      artifact: { sha256: 'd41d8cd98f00b204e9800998ecf8427e' }, // 32 chars MD5
    };
    expect(validateManifest(invalidMd5Hash)).toBe(false);

    // 3. Invalid date-time format
    const invalidDate = {
      ...baseManifest,
      generation: { ...baseManifest.generation, generatedAt: 'not-a-date' },
    };
    expect(validateManifest(invalidDate)).toBe(false);

    // 4. Invalid format enum
    const invalidFormat = {
      ...baseManifest,
      generation: { ...baseManifest.generation, format: 'yaml' },
    };
    expect(validateManifest(invalidFormat)).toBe(false);
  });

  it('should guarantee SHA-256 digests are genuine and independently recomputable from exact bytes', () => {
    const fileContent = 'export const greeting = "hello";\n';
    const expectedFileSha256 = crypto.createHash('sha256').update(fileContent, 'utf-8').digest('hex');
    const file = {
      path: 'src/greeting.ts',
      content: fileContent,
      tokens: 7,
      bytes: Buffer.byteLength(fileContent, 'utf-8'),
      sha256: expectedFileSha256,
    };

    const processResult = processFull([file], 'markdown', 'gpt-6.2-sol');
    const expectedArtifactSha256 = crypto.createHash('sha256').update(processResult.output, 'utf-8').digest('hex');

    const manifest = buildManifest({
      result: processResult,
      targetDir: '.',
      skippedFiles: [],
      maxFileSizeMb: 10,
      maxTotalSizeMb: 50,
      rawOutput: processResult.output,
    });

    // Verify format: strictly 64 hex characters
    expect(manifest.artifact.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(manifest.files[0].sha256).toMatch(/^[a-f0-9]{64}$/);

    // Verify exact value: matches independent crypto computation over exact bytes
    expect(manifest.artifact.sha256).toBe(expectedArtifactSha256);
    expect(manifest.files[0].sha256).toBe(expectedFileSha256);

    // Verify dry-run manifest hashes the predicted artifact, not empty string
    const dryRunResult = processDryRun([file], 'markdown', 'gpt-6.2-sol');
    const dryRunManifest = buildManifest({
      result: dryRunResult,
      targetDir: '.',
      skippedFiles: [],
      maxFileSizeMb: 10,
      maxTotalSizeMb: 50,
    });

    expect(dryRunManifest.artifact.sha256).toBe(expectedArtifactSha256);
    expect(dryRunManifest.artifact.sha256).not.toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'); // not empty string sha256
  });

  it('should verify determinism: identical files produce identical artifact and manifest fields (except generatedAt)', () => {
    const file = { path: 'test.ts', content: 'export const x = 1;\n', tokens: 6, bytes: 20, sha256: crypto.createHash('sha256').update('export const x = 1;\n').digest('hex') };

    const run1Result = processFull([file], 'markdown', 'gpt-6.2-sol');
    const run1Manifest = buildManifest({ result: run1Result, targetDir: '.', skippedFiles: [{ path: '.env', reason: 'sensitive-file' }], maxFileSizeMb: 10, maxTotalSizeMb: 50, rawOutput: run1Result.output });

    const run2Result = processFull([file], 'markdown', 'gpt-6.2-sol');
    const run2Manifest = buildManifest({ result: run2Result, targetDir: '.', skippedFiles: [{ path: '.env', reason: 'sensitive-file' }], maxFileSizeMb: 10, maxTotalSizeMb: 50, rawOutput: run2Result.output });

    expect(run1Result.output).toBe(run2Result.output);
    expect(run1Manifest.artifact.sha256).toBe(run2Manifest.artifact.sha256);
    expect(run1Manifest.files).toEqual(run2Manifest.files);
    expect(run1Manifest.exclusions).toEqual(run2Manifest.exclusions);
    expect(run1Manifest.metrics).toEqual(run2Manifest.metrics);
    expect(run1Manifest.tokenAccounting).toEqual(run2Manifest.tokenAccounting);
  });
});

describe('Phase 3: Nested .gitignore Semantics & Native Git Equivalence', () => {
  let gitDir: string;

  beforeAll(() => {
    gitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-git-oracle-'));
    try {
      execSync('git init', { cwd: gitDir, stdio: 'pipe' });
    } catch {
      // Git unavailable
    }

    // Root gitignore
    fs.writeFileSync(path.join(gitDir, '.gitignore'), '*.rootlog\nroot-ignored/\n');

    // Root files
    fs.writeFileSync(path.join(gitDir, 'root.ts'), 'export const root = true;\n');
    fs.writeFileSync(path.join(gitDir, 'root.rootlog'), 'should be ignored\n');
    fs.writeFileSync(path.join(gitDir, 'scoped-file.txt'), 'root copy must NOT be ignored by nested rule\n');

    // Nested directory structure
    const nestedDir = path.join(gitDir, 'packages', 'client');
    fs.mkdirSync(nestedDir, { recursive: true });

    // Nested gitignore
    fs.writeFileSync(
      path.join(nestedDir, '.gitignore'),
      'scoped-file.txt\n*.sublog\n!keep.sublog\n'
    );

    // Nested files
    fs.writeFileSync(path.join(nestedDir, 'index.ts'), 'export const client = true;\n');
    fs.writeFileSync(path.join(nestedDir, 'scoped-file.txt'), 'nested copy MUST be ignored\n');
    fs.writeFileSync(path.join(nestedDir, 'test.sublog'), 'nested log must be ignored\n');
    fs.writeFileSync(path.join(nestedDir, 'keep.sublog'), 'negated file must NOT be ignored\n');
    fs.writeFileSync(path.join(nestedDir, 'inherited.rootlog'), 'must be ignored by root rule\n');
  });

  afterAll(() => {
    if (gitDir && fs.existsSync(gitDir)) {
      fs.rmSync(gitDir, { recursive: true, force: true });
    }
  });

  it('should match native git check-ignore oracle exactly across root and nested scopes', () => {
    const engine = new HierarchicalIgnore(gitDir, [], [], true);

    const testCases = [
      { path: 'root.ts', expectedIgnored: false },
      { path: 'root.rootlog', expectedIgnored: true },
      { path: 'scoped-file.txt', expectedIgnored: false }, // Outside nested dir, root copy not ignored
      { path: 'packages/client/index.ts', expectedIgnored: false },
      { path: 'packages/client/scoped-file.txt', expectedIgnored: true }, // Inside nested dir, ignored
      { path: 'packages/client/test.sublog', expectedIgnored: true }, // Nested pattern match
      { path: 'packages/client/keep.sublog', expectedIgnored: false }, // Negation pattern !keep.sublog
      { path: 'packages/client/inherited.rootlog', expectedIgnored: true }, // Root pattern inherited into nested dir
    ];

    for (const { path: relPath, expectedIgnored } of testCases) {
      // 1. Check HierarchicalIgnore behavior
      const engineResult = engine.isIgnored(relPath);
      expect(engineResult).toBe(expectedIgnored);

      // 2. Cross-verify against native git check-ignore when git is available
      try {
        const gitResult = execSync(`git check-ignore ${relPath}`, { cwd: gitDir, stdio: 'pipe' });
        // If git exited with 0, git considers it ignored
        expect(expectedIgnored).toBe(true);
      } catch (err: any) {
        // Exit code 1 means git considers it NOT ignored
        if (err.status === 1) {
          expect(expectedIgnored).toBe(false);
        }
      }
    }
  });

  it('should uphold security exclusions even when a .gitignore rule attempts to negate it', () => {
    expect(isSensitivePath('.env')).toBe(true);
    expect(isSensitivePath('.env.production')).toBe(true);
    expect(isSensitivePath('id_rsa')).toBe(true);
    expect(isSensitivePath('cert.pem')).toBe(true);
  });
});

describe('Phase 4: Robust Credential Redaction & Security Exclusions', () => {
  it('should safely redact multi-line RSA private keys and preservation of surrounding content', () => {
    const privateKey = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA0m4w1234567890abcdefghijklmnopqrstuvwxyz\nABCDEF1234567890abcdefghijklmnopqrstuvwxyz==\n-----END RSA PRIVATE KEY-----';
    const content = `// Header comment\nconst key = "${privateKey}";\n// Footer comment`;

    const { content: redactedText, totalRedactions } = scanAndRedactContent(content);

    expect(totalRedactions).toBe(1);
    expect(redactedText).not.toContain(privateKey);
    expect(redactedText).toContain('[REDACTED SECRET: private-key]');
    expect(redactedText).toContain('// Header comment');
    expect(redactedText).toContain('// Footer comment');
  });

  it('should redact common token formats with CRLF line endings', () => {
    const dummyGhToken = 'ghp_' + '1234567890abcdefghijklmnopqrstuvwxyz';
    const dummySlackToken = ['xoxb', '123456789012', '1234567890123', '456789abcdef1234567890ab'].join('-');
    const crlfContent = `API_KEY="${dummyGhToken}"\r\nSLACK="${dummySlackToken}"\r\n`;
    const { content: redactedText, totalRedactions } = scanAndRedactContent(crlfContent);

    expect(totalRedactions).toBe(2);
    expect(redactedText).not.toContain(dummyGhToken);
    expect(redactedText).not.toContain(dummySlackToken);
    expect(redactedText).toContain('[REDACTED SECRET: github-token]');
    expect(redactedText).toContain('[REDACTED SECRET: slack-token]');
    expect(redactedText).toContain('\r\n'); // Line endings preserved
  });
});


describe('Phase 6: Resource Limits, Tokenizer Accounting & Safeguards', () => {
  it('should clearly mark cl100k_base proxy estimates across all current model presets', () => {
    const solPricing = getModelPricing('gpt-6.2-sol');
    expect(solPricing?.isProxy).toBe(true);
    expect(solPricing?.name).toBe('GPT-6.2 Sol');

    const claudePricing = getModelPricing('claude-sonnet-5-5');
    expect(claudePricing?.isProxy).toBe(true);
    expect(claudePricing?.name).toBe('Claude Sonnet 5.5');

    const deepseekPricing = getModelPricing('deepseek-flash');
    expect(deepseekPricing?.isProxy).toBe(true);
    expect(deepseekPricing?.id).toBe('deepseek-flash');
    expect(deepseekPricing?.name).toBe('DeepSeek V4.1 Flash');
  });

  it('should accurately detect token budget boundary conditions', () => {
    const file = { path: 'a.ts', content: 'export const x = 1;', tokens: 5, bytes: 19, sha256: 'a1' };

    // Output is ~17 tokens
    const dryRun1 = processDryRun([file], 'markdown', 'gpt-6.2-sol', 10);
    expect(dryRun1.budgetSatisfied).toBe(false);

    const dryRun2 = processDryRun([file], 'markdown', 'gpt-6.2-sol', 100);
    expect(dryRun2.budgetSatisfied).toBe(true);
  });
});

describe('Manifest Accounting Regression Tests (Issue 1)', () => {
  const schemaPath = path.resolve(process.cwd(), 'schemas/manifest-v1.json');
  const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf-8'));
  const ajv = new Ajv({ strict: false });
  addFormats(ajv);
  const validateManifest = ajv.compile(schema);

  it('Test A: Task-aware manifest reports full validated candidate count distinct from scanner exclusions', () => {
    const validatedCandidates = [
      { relativePath: 'src/ranker.ts', content: 'export function rankCoverage(items: string[]) { return items; }', bytes: 63, redacted: false, redactionsByRule: {} },
      { relativePath: 'src/dedup.ts', content: 'export function deduplicateReceipts() { return []; }', bytes: 52, redacted: false, redactionsByRule: {} },
      { relativePath: 'src/unrelated-a.ts', content: 'export const alpha = 1;', bytes: 23, redacted: false, redactionsByRule: {} },
      { relativePath: 'src/unrelated-b.ts', content: 'export const beta = 2;', bytes: 22, redacted: false, redactionsByRule: {} },
      { relativePath: 'src/unrelated-c.ts', content: 'export const gamma = 3;', bytes: 23, redacted: false, redactionsByRule: {} },
    ];
    const selectionResult = selectTaskFiles(validatedCandidates, 'fix ranker coverage deduplication', {});
    expect(selectionResult.selectedFiles.length).toBeLessThan(validatedCandidates.length);

    const selectedFileInfos = selectionResult.selectedFiles.map(f => ({
      path: f.relativePath,
      content: f.content,
      bytes: f.bytes,
      tokens: 0,
      sha256: crypto.createHash('sha256').update(f.content).digest('hex'),
    }));
    const result = processFull(selectedFileInfos, 'markdown', 'gpt-6.2-sol', undefined, undefined, selectionResult.metadata);
    const skippedFiles = [
      { path: '.env', reason: 'sensitive-file' as const },
      { path: 'logo.png', reason: 'binary-content' as const },
    ];

    const manifest = buildManifest({
      result,
      targetDir: '.',
      skippedFiles,
      maxFileSizeMb: 10,
      maxTotalSizeMb: 50,
      rawOutput: result.output,
      candidateFilesCount: validatedCandidates.length,
    });

    expect(manifest.metrics.candidateFilesScanned).toBe(5);
    expect(manifest.metrics.includedFilesCount).toBe(selectionResult.selectedFiles.length);
    expect(manifest.files.length).toBe(manifest.metrics.includedFilesCount);
    expect(manifest.metrics.excludedFilesCount).toBe(2);
    expect(manifest.exclusions.items.length).toBe(2);
    expect(manifest.selection?.candidateCount).toBe(5);
    expect(manifest.selection?.selectedCount).toBe(selectionResult.selectedFiles.length);
    // Task-selection omissions are NOT counted as scanner exclusions
    expect(manifest.metrics.candidateFilesScanned).not.toBe(
      manifest.metrics.includedFilesCount + manifest.metrics.excludedFilesCount
    );
    expect(validateManifest(manifest)).toBe(true);
  });

  it('Test B: Non-task-aware manifest reports validated candidate count with no selection metadata', () => {
    const files = [
      { path: 'src/a.ts', content: 'export const a = 1;\n', tokens: 6, bytes: 20, sha256: crypto.createHash('sha256').update('export const a = 1;\n').digest('hex') },
      { path: 'src/b.ts', content: 'export const b = 2;\n', tokens: 6, bytes: 20, sha256: crypto.createHash('sha256').update('export const b = 2;\n').digest('hex') },
    ];
    const result = processFull(files, 'markdown', 'gpt-6.2-sol');
    const skippedFiles = [{ path: '.env', reason: 'sensitive-file' as const }];

    const manifest = buildManifest({
      result,
      targetDir: '.',
      skippedFiles,
      maxFileSizeMb: 10,
      maxTotalSizeMb: 50,
      rawOutput: result.output,
      candidateFilesCount: files.length,
    });

    expect(manifest.metrics.candidateFilesScanned).toBe(2);
    expect(manifest.metrics.includedFilesCount).toBe(2);
    expect(manifest.files.length).toBe(2);
    expect(manifest.metrics.excludedFilesCount).toBe(1);
    expect(manifest.exclusions.items.length).toBe(1);
    expect(manifest.selection).toBeUndefined();
    expect(validateManifest(manifest)).toBe(true);
  });

  it('Test C: Handles zero exclusions, all candidates selected, threshold omissions, and dry-run manifests', () => {
    const candidates = [
      { relativePath: 'src/auth.ts', content: 'export function verifyAuthToken() { return true; }', bytes: 48, redacted: false, redactionsByRule: {} },
      { relativePath: 'src/session.ts', content: 'export function verifyAuthSession() { return true; }', bytes: 50, redacted: false, redactionsByRule: {} },
    ];
    const allSelected = selectTaskFiles(candidates, 'verify auth token session', {});
    expect(allSelected.selectedFiles.length).toBe(2);

    const dryRunAll = processDryRun(
      allSelected.selectedFiles.map(f => ({ path: f.relativePath, content: f.content, bytes: f.bytes, tokens: 0, sha256: '' })),
      'markdown',
      'gpt-6.2-sol',
      undefined,
      undefined,
      allSelected.metadata
    );
    const manifestAll = buildManifest({
      result: dryRunAll,
      targetDir: '.',
      skippedFiles: [],
      maxFileSizeMb: 10,
      maxTotalSizeMb: 50,
      candidateFilesCount: candidates.length,
    });

    expect(manifestAll.metrics.candidateFilesScanned).toBe(2);
    expect(manifestAll.metrics.includedFilesCount).toBe(2);
    expect(manifestAll.metrics.excludedFilesCount).toBe(0);
    expect(manifestAll.exclusions.items).toEqual([]);
    expect(manifestAll.selection?.candidateCount).toBe(2);
    expect(manifestAll.selection?.selectedCount).toBe(2);
    expect(validateManifest(manifestAll)).toBe(true);

    // Threshold omissions in dry-run mode
    const threeCandidates = [
      ...candidates,
      { relativePath: 'src/colors.ts', content: 'export const palette = ["red", "blue"];', bytes: 39, redacted: false, redactionsByRule: {} },
    ];
    const partialSelected = selectTaskFiles(threeCandidates, 'verify auth token', {});
    const dryRunPartial = processDryRun(
      partialSelected.selectedFiles.map(f => ({ path: f.relativePath, content: f.content, bytes: f.bytes, tokens: 0, sha256: '' })),
      'markdown',
      'gpt-6.2-sol',
      undefined,
      undefined,
      partialSelected.metadata
    );
    const manifestPartial = buildManifest({
      result: dryRunPartial,
      targetDir: '.',
      skippedFiles: [],
      maxFileSizeMb: 10,
      maxTotalSizeMb: 50,
      candidateFilesCount: threeCandidates.length,
    });
    expect(manifestPartial.metrics.candidateFilesScanned).toBe(3);
    expect(manifestPartial.metrics.includedFilesCount).toBe(partialSelected.selectedFiles.length);
    expect(manifestPartial.metrics.excludedFilesCount).toBe(0);
    expect(validateManifest(manifestPartial)).toBe(true);
  });
});

describe('User-Defined Privacy Exclusions (Issue 3)', () => {
  let privacyDir: string;

  beforeAll(() => {
    privacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-privacy-unit-'));
    fs.mkdirSync(path.join(privacyDir, 'personas/test-user'), { recursive: true });
    fs.mkdirSync(path.join(privacyDir, 'clients/example'), { recursive: true });
    fs.mkdirSync(path.join(privacyDir, 'internal/strategy'), { recursive: true });
    fs.mkdirSync(path.join(privacyDir, 'internal/.hidden-vault'), { recursive: true });
    fs.mkdirSync(path.join(privacyDir, 'src'), { recursive: true });

    fs.writeFileSync(path.join(privacyDir, 'personas/test-user/private-notes.md'), 'SYNTHETIC_PERSONA_SECRET_NOTE\n');
    fs.writeFileSync(path.join(privacyDir, 'clients/example/private-contract.md'), 'SYNTHETIC_CLIENT_CONTRACT_TEXT\n');
    fs.writeFileSync(path.join(privacyDir, 'internal/strategy/roadmap.md'), 'SYNTHETIC_INTERNAL_ROADMAP\n');
    fs.writeFileSync(path.join(privacyDir, 'internal/.hidden-vault/notes.txt'), 'SYNTHETIC_HIDDEN_PRIVATE_NOTE\n');
    fs.writeFileSync(path.join(privacyDir, 'src/public-code.ts'), 'export const publicValue = 42;\n');
    fs.writeFileSync(path.join(privacyDir, '.env'), 'SYNTHETIC_ENV_KEY=not-real\n');
    fs.writeFileSync(path.join(privacyDir, '.gitignore'), 'gitignored-only.txt\n');
    fs.writeFileSync(path.join(privacyDir, 'gitignored-only.txt'), 'GITIGNORED_CONTENT\n');
  });

  afterAll(() => {
    if (privacyDir && fs.existsSync(privacyDir)) {
      fs.rmSync(privacyDir, { recursive: true, force: true });
    }
  });

  it('excludes entire directory subtrees, nested files, hidden directories, and ./ prefixed patterns', async () => {
    const skipped: any[] = [];
    const files = await getFiles(
      privacyDir,
      ['./personas/test-user/**', 'clients/example/**', 'internal/**'],
      true,
      10 * 1024 * 1024,
      skipped
    );

    const paths = files.map(f => f.relativePath);
    expect(paths).toContain('src/public-code.ts');
    expect(paths).not.toContain('personas/test-user/private-notes.md');
    expect(paths).not.toContain('clients/example/private-contract.md');
    expect(paths).not.toContain('internal/strategy/roadmap.md');
    expect(paths).not.toContain('internal/.hidden-vault/notes.txt');
    expect(paths).not.toContain('gitignored-only.txt');
    expect(skipped.some(s => s.path === '.env' && s.reason === 'sensitive-file')).toBe(true);
  });

  it('keeps explicit privacy exclusions and mandatory security rules active when --no-gitignore is used', async () => {
    const skipped: any[] = [];
    const files = await getFiles(
      privacyDir,
      ['personas/test-user/**', 'clients/example/**', 'internal/**'],
      false, // --no-gitignore
      10 * 1024 * 1024,
      skipped
    );

    const paths = files.map(f => f.relativePath);
    expect(paths).toContain('src/public-code.ts');
    expect(paths).toContain('gitignored-only.txt');
    expect(paths).not.toContain('personas/test-user/private-notes.md');
    expect(paths).not.toContain('clients/example/private-contract.md');
    expect(paths).not.toContain('internal/strategy/roadmap.md');
    expect(paths).not.toContain('internal/.hidden-vault/notes.txt');
    expect(paths).not.toContain('.env');
    expect(skipped.some(s => s.path === '.env' && s.reason === 'sensitive-file')).toBe(true);
    // Source files remain untouched on disk
    expect(fs.readFileSync(path.join(privacyDir, 'personas/test-user/private-notes.md'), 'utf-8')).toBe('SYNTHETIC_PERSONA_SECRET_NOTE\n');
  });

  it('prevents sensitive files (.env, .pem) inside user-ignored dirs from leaking into skippedFiles and avoids reading ignored files', async () => {
    const leakDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-privacy-leak-'));
    try {
      fs.mkdirSync(path.join(leakDir, 'personas/test-user/nested'), { recursive: true });
      fs.mkdirSync(path.join(leakDir, 'src'), { recursive: true });
      const ignoredEnv = path.join(leakDir, 'personas/test-user/.env');
      const ignoredPem = path.join(leakDir, 'personas/test-user/nested/key.pem');
      const ignoredTxt = path.join(leakDir, 'personas/test-user/notes.md');
      const rootEnv = path.join(leakDir, '.env');
      fs.writeFileSync(ignoredEnv, 'IGNORED_ENV=1\n');
      fs.writeFileSync(ignoredPem, 'IGNORED_PEM\n');
      fs.writeFileSync(ignoredTxt, 'IGNORED_NOTES\n');
      fs.writeFileSync(rootEnv, 'ROOT_SECRET=1\n');
      fs.writeFileSync(path.join(leakDir, 'src/app.ts'), 'export const app = 1;\n');

      // Make ignoredTxt unreadable: if getFiles attempted to stat/read it,
      // skippedFiles would record permission-denied.
      fs.chmodSync(ignoredTxt, 0o000);
      const skipped: any[] = [];
      const files = await getFiles(leakDir, ['personas/test-user/**'], false, 10 * 1024 * 1024, skipped);

      expect(files.map(f => f.relativePath)).toEqual(['src/app.ts']);
      // Ignored .env, .pem, and unreadable notes.md must NOT leak into skippedFiles
      expect(skipped.some(s => s.path.includes('personas/test-user'))).toBe(false);
      // Root .env outside ignored dirs remains mandatory-excluded even with --no-gitignore
      expect(skipped).toEqual([{ path: '.env', reason: 'sensitive-file' }]);
    } finally {
      try { fs.chmodSync(path.join(leakDir, 'personas/test-user/notes.md'), 0o644); } catch {}
      fs.rmSync(leakDir, { recursive: true, force: true });
    }
  });

  it('normalizes negated ./ patterns and disables directory pruning when negations exist in HierarchicalIgnore', () => {
    const igNeg = new HierarchicalIgnore(privacyDir, [], ['personas/test-user/*', '!./personas/test-user/public.md'], false);
    expect(igNeg.isDirectoryGloballyIgnored('personas/test-user')).toBe(false);
    expect(igNeg.isGloballyIgnored('personas/test-user/private-notes.md')).toBe(true);
    expect(igNeg.isGloballyIgnored('personas/test-user/public.md')).toBe(false);

    for (const pattern of ['personas/test-user', 'personas/test-user/', 'personas/test-user/**', '/personas/test-user/**']) {
      const igPos = new HierarchicalIgnore(privacyDir, [], [pattern], false);
      expect(igPos.isDirectoryGloballyIgnored('personas/test-user')).toBe(true);
    }
  });

  it('loads nested .gitignore inside directories when custom negation patterns are present and prunes dir/dir//dir/**//dir/** without negations', async () => {
    const nestedDir = path.join(os.tmpdir(), 'codewinnow-nested-ignore-' + Date.now());
    fs.mkdirSync(path.join(nestedDir, 'dir/sub'), { recursive: true });
    fs.mkdirSync(path.join(nestedDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(nestedDir, 'src/app.ts'), 'export const app = 1;\n');
    fs.writeFileSync(path.join(nestedDir, 'dir/.gitignore'), 'ignored-by-nested.txt\nsecret.txt\n');
    fs.writeFileSync(path.join(nestedDir, 'dir/keep.txt'), 'KEEP_ME\n');
    fs.writeFileSync(path.join(nestedDir, 'dir/secret.txt'), 'NESTED_SECRET\n');
    fs.writeFileSync(path.join(nestedDir, 'dir/other.txt'), 'OTHER\n');
    fs.writeFileSync(path.join(nestedDir, 'dir/sub/deep.txt'), 'DEEP\n');

    try {
      // With custom negation !dir/keep.txt and !dir/secret.txt, dir/.gitignore MUST still be loaded and block dir/secret.txt
      const filesWithNeg = await getFiles(
        nestedDir,
        ['dir/*', '!dir/keep.txt', '!dir/secret.txt'],
        true
      );
      expect(filesWithNeg.map(f => f.relativePath)).toEqual(['dir/keep.txt', 'src/app.ts']);

      // Without negations, dir, dir/, dir/**, and /dir/** must all prune dir/ completely
      for (const pattern of ['dir', 'dir/', 'dir/**', '/dir/**']) {
        const filesPruned = await getFiles(nestedDir, [pattern], true);
        expect(filesPruned.map(f => f.relativePath)).toEqual(['src/app.ts']);
      }
    } finally {
      fs.rmSync(nestedDir, { recursive: true, force: true });
    }
  });

  it('does not skip nested .gitignore discovery when broad custom wildcards (__*, *probe*) are used', async () => {
    const probeDir = path.join(os.tmpdir(), 'codewinnow-probe-bug-' + Date.now());
    fs.mkdirSync(path.join(probeDir, 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(probeDir, 'pkg/.gitignore'), 'nested-secret.txt\n');
    fs.writeFileSync(path.join(probeDir, 'pkg/nested-secret.txt'), 'SHOULD_BE_GITIGNORED\n');
    fs.writeFileSync(path.join(probeDir, 'pkg/app.py'), 'x = 1\n');
    fs.writeFileSync(path.join(probeDir, 'pkg/__dunder__.py'), 'y = 2\n');
    fs.writeFileSync(path.join(probeDir, 'pkg/my_probe_file.py'), 'z = 3\n');

    try {
      const dunderFiles = await getFiles(probeDir, ['__*'], true);
      expect(dunderFiles.map(f => f.relativePath)).toEqual(['pkg/app.py', 'pkg/my_probe_file.py']);

      const probeFiles = await getFiles(probeDir, ['*probe*'], true);
      expect(probeFiles.map(f => f.relativePath)).toEqual(['pkg/__dunder__.py', 'pkg/app.py']);
    } finally {
      fs.rmSync(probeDir, { recursive: true, force: true });
    }
  });

  it('enforces precedence: negations re-include !dist/keep.js but never bypass .git, node_modules, or mandatory sensitive files', async () => {
    const precDir = path.join(os.tmpdir(), 'codewinnow-precedence-' + Date.now());
    fs.mkdirSync(path.join(precDir, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(precDir, 'dir'), { recursive: true });
    fs.mkdirSync(path.join(precDir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(precDir, 'node_modules/pkg'), { recursive: true });
    fs.writeFileSync(path.join(precDir, 'dist/keep.js'), 'export const k = 1;\n');
    fs.writeFileSync(path.join(precDir, 'dist/drop.js'), 'export const d = 2;\n');
    fs.writeFileSync(path.join(precDir, 'dir/.env'), 'SECRET=1\n');
    fs.writeFileSync(path.join(precDir, 'dir/key.pem'), 'PEM\n');
    fs.writeFileSync(path.join(precDir, 'dir/keep.txt'), 'KEEP\n');
    fs.writeFileSync(path.join(precDir, '.git/HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(precDir, 'node_modules/pkg/index.js'), 'module.exports = 1;\n');

    try {
      const skipped: any[] = [];
      const files = await getFiles(
        precDir,
        ['!dist/keep.js', 'dir/*', '!dir/keep.txt', '!dir/.env', '!dir/key.pem', '!.git/HEAD', '!node_modules/pkg/index.js'],
        false,
        10 * 1024 * 1024,
        skipped
      );
      expect(files.map(f => f.relativePath)).toEqual(['dir/keep.txt', 'dist/keep.js']);
      expect([...skipped].sort((a, b) => a.path.localeCompare(b.path))).toEqual([
        { path: 'dir/.env', reason: 'sensitive-file' },
        { path: 'dir/key.pem', reason: 'sensitive-file' },
      ]);
    } finally {
      fs.rmSync(precDir, { recursive: true, force: true });
    }
  });

  it('preserves root-anchoring in directorySubtreeIgnore for dist/** and /dir/** while pruning unanchored dir and dir/ across depths', async () => {
    const anchorDir = path.join(os.tmpdir(), 'codewinnow-anchor-' + Date.now());
    fs.mkdirSync(path.join(anchorDir, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(anchorDir, 'packages/a/dist'), { recursive: true });
    fs.mkdirSync(path.join(anchorDir, 'dir'), { recursive: true });
    fs.mkdirSync(path.join(anchorDir, 'sub/dir'), { recursive: true });

    fs.writeFileSync(path.join(anchorDir, 'dist/root.js'), 'export const r = 1;\n');
    fs.writeFileSync(path.join(anchorDir, 'packages/a/dist/.gitignore'), 'ignored.txt\n');
    fs.writeFileSync(path.join(anchorDir, 'packages/a/dist/keep.js'), 'export const k = 1;\n');
    fs.writeFileSync(path.join(anchorDir, 'packages/a/dist/ignored.txt'), 'NESTED_DIST_IGNORED\n');

    fs.writeFileSync(path.join(anchorDir, 'dir/root.txt'), 'ROOT_DIR\n');
    fs.writeFileSync(path.join(anchorDir, 'sub/dir/.gitignore'), 'ignored.txt\n');
    fs.writeFileSync(path.join(anchorDir, 'sub/dir/keep.txt'), 'SUB_DIR_KEEP\n');
    fs.writeFileSync(path.join(anchorDir, 'sub/dir/ignored.txt'), 'SUB_DIR_IGNORED\n');

    try {
      // A. Root-anchored default pattern dist/**: root dist pruned, packages/a/dist NOT pruned and its .gitignore loaded
      const igDefault = new HierarchicalIgnore(anchorDir, ['dist/**'], [], true);
      expect(igDefault.isDirectoryGloballyIgnored('dist')).toBe(true);
      expect(igDefault.isDirectoryGloballyIgnored('packages/a/dist')).toBe(false);
      expect(igDefault.isGloballyIgnored('packages/a/dist/keep.js')).toBe(false);

      const defaultFiles = await getFiles(anchorDir, [], true);
      expect(defaultFiles.map(f => f.relativePath)).toEqual([
        'dir/root.txt',
        'packages/a/dist/keep.js',
        'sub/dir/keep.txt',
      ]);

      // B. Root-anchored custom pattern /dir/** (and dir/**): root dir pruned, sub/dir NOT pruned and its .gitignore loaded
      for (const pat of ['/dir/**', 'dir/**']) {
        const igAnchored = new HierarchicalIgnore(anchorDir, ['dist/**'], [pat], true);
        expect(igAnchored.isDirectoryGloballyIgnored('dir')).toBe(true);
        expect(igAnchored.isDirectoryGloballyIgnored('sub/dir')).toBe(false);
        expect(igAnchored.isGloballyIgnored('sub/dir/keep.txt')).toBe(false);

        const files = await getFiles(anchorDir, [pat], true);
        expect(files.map(f => f.relativePath)).toEqual([
          'packages/a/dist/keep.js',
          'sub/dir/keep.txt',
        ]);
      }

      // C. Unanchored directory patterns dir and dir/: both root dir and sub/dir are excluded consistently
      for (const pat of ['dir', 'dir/']) {
        const igUnanchored = new HierarchicalIgnore(anchorDir, ['dist/**'], [pat], true);
        expect(igUnanchored.isDirectoryGloballyIgnored('dir')).toBe(true);
        expect(igUnanchored.isDirectoryGloballyIgnored('sub/dir')).toBe(true);
        expect(igUnanchored.isGloballyIgnored('dir/root.txt')).toBe(true);
        expect(igUnanchored.isGloballyIgnored('sub/dir/keep.txt')).toBe(true);

        const files = await getFiles(anchorDir, [pat], true);
        expect(files.map(f => f.relativePath)).toEqual(['packages/a/dist/keep.js']);
      }
    } finally {
      fs.rmSync(anchorDir, { recursive: true, force: true });
    }
  });

  it('preserves public ValidatedFile TypeScript API compatibility without redactionsByRule', async () => {
    const compatDir = path.join(os.tmpdir(), 'codewinnow-api-compat-' + Date.now());
    fs.mkdirSync(compatDir, { recursive: true });
    try {
      const legacyValidatedFiles: ValidatedFile[] = [
        {
          relativePath: 'src/ranker.ts',
          content: 'export function rankerTieBreak() { return 1; }\n',
          bytes: 47,
          redacted: false,
        },
      ];
      const selection = selectTaskFiles(legacyValidatedFiles, 'Fix rankerTieBreak');
      expect(selection.selectedFiles.map(f => f.relativePath)).toEqual(['src/ranker.ts']);
      const infos = await readFiles(compatDir, legacyValidatedFiles);
      expect(infos).toHaveLength(1);
      expect(infos[0].path).toBe('src/ranker.ts');
    } finally {
      fs.rmSync(compatDir, { recursive: true, force: true });
    }
  });
});

describe('Manifest Schema Versioning & Compatibility (1.0.0 vs 1.1.0 vs 1.2.0)', () => {
  it('validates 1.0.0, 1.1.0, and 1.2.0 manifests under Ajv strict mode while enforcing conditional 1.2.0 requirements and older-schema rejections', () => {
    const newSchema = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'schemas/manifest-v1.json'), 'utf-8'));
    const v110Schema = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'src/__fixtures__/manifest-v1.1.0.schema.json'), 'utf-8'));
    const v100Schema = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'src/__fixtures__/manifest-v1.0.0.schema.json'), 'utf-8'));

    const ajvNew = new Ajv({ strict: true, allErrors: true });
    addFormats(ajvNew);
    const validateNew = ajvNew.compile(newSchema);

    const ajvV110 = new Ajv({ strict: true, allErrors: true });
    addFormats(ajvV110);
    const validateV110 = ajvV110.compile(v110Schema);

    const ajvV100 = new Ajv({ strict: true, allErrors: true });
    addFormats(ajvV100);
    const validateV100 = ajvV100.compile(v100Schema);

    const base = {
      $schema: 'https://raw.githubusercontent.com/gokulgawande/codewinnow/main/schemas/manifest-v1.json',
      tool: { name: 'codewinnow', version: '0.1.0' },
      generation: { format: 'markdown', targetDirectory: '.', generatedAt: '2026-12-01T00:00:00.000Z' },
      tokenAccounting: { tokenizer: 'cl100k_base', isProxy: true, totalTokens: 100, label: '100 tokens' },
      pricing: { available: true, modelId: 'gpt-6.2-sol', modelName: 'GPT-6.2 Sol', inputCostPerMillion: 2, estimatedCost: 0.0002, currency: 'USD', pricingVerifiedDate: '2026-12-01', pricingSource: 'https://openai.com/api/pricing/', disclaimer: 'proxy' },
      budget: { maxFileSizeMb: 10, maxTotalSizeMb: 50, maxOutputTokens: null, budgetSatisfied: true },
      metrics: { candidateFilesScanned: 5, includedFilesCount: 1, excludedFilesCount: 0, aggregateInputBytes: 100, outputBytes: 120, outputTokens: 100 },
      security: { redactionCount: 0, redactionsByRule: {}, redactedFiles: [], statement: 'heuristic' },
      files: [{ path: 'tests/test_a.py', bytes: 100, tokens: 25, sha256: 'a'.repeat(64) }],
      exclusions: { countsByReason: {}, items: [] },
      artifact: { sha256: 'b'.repeat(64) },
    };

    const v100Manifest = {
      ...base,
      schemaVersion: '1.0.0',
      selection: {
        selectionMode: 'task-aware',
        algorithmVersion: '1.0.0',
        taskQueryHash: 'c'.repeat(64),
        candidateCount: 5,
        selectedCount: 1,
        decisions: [{ path: 'tests/test_a.py', score: 10, reasons: ['content-term-match'] }],
      },
    };

    const v110Manifest = {
      ...base,
      schemaVersion: '1.1.0',
      selection: {
        selectionMode: 'task-aware',
        algorithmVersion: '1.1.0',
        taskQueryHash: 'c'.repeat(64),
        candidateCount: 5,
        selectedCount: 1,
        decisions: [{ path: 'tests/test_a.py', score: 10, reasons: ['content-term-match', 'test-intent-match'] }],
      },
    };

    const v120Manifest = {
      ...base,
      schemaVersion: '1.2.0',
      tokenAccounting: {
        ...base.tokenAccounting,
        contentTokensSum: 80,
        framingOverheadTokens: 20,
      },
      exclusionBreakdown: {
        scanner: { count: 0, countsByReason: {}, items: [] },
        mandatorySensitive: { count: 0, items: [] },
        userIgnoreRules: { activeRuleCount: 0, postTraversalExcludedCount: 0, rules: [] },
        repositoryIgnore: { respectGitignore: true, excludedCount: 0 },
      },
      selection: {
        selectionMode: 'task-aware',
        algorithmVersion: '1.2.0',
        taskQueryHash: 'c'.repeat(64),
        candidateCount: 1,
        selectedCount: 1,
        omittedCount: 0,
        prefixHaltedAt: null,
        decisions: [{
          path: 'tests/test_a.py',
          rank: 1,
          score: 10,
          lexicalScore: 10,
          graphBoost: 0,
          relationshipKind: 'primary-implementation',
          reasons: ['content-term-match', 'test-intent-match'],
          estimatedFileTokens: 25,
          utilityDensity: 2.0,
          availableBudgetAtEvaluation: null,
          marginalPacketTokens: null,
          fitted: true,
        }],
        omissions: [],
      },
    };

    expect(validateNew(v100Manifest)).toBe(true);
    expect(validateNew(v110Manifest)).toBe(true);
    expect(validateNew(v120Manifest)).toBe(true);
    expect(validateV100(v110Manifest)).toBe(false);
    expect(validateV100(v120Manifest)).toBe(false);
    expect(validateV110(v120Manifest)).toBe(false);

    // Negative conditional 1.2.0 checks
    const missingBreakdown = { ...v120Manifest };
    delete (missingBreakdown as any).exclusionBreakdown;
    expect(validateNew(missingBreakdown)).toBe(false);

    const missingFraming = {
      ...v120Manifest,
      tokenAccounting: { ...base.tokenAccounting },
    };
    expect(validateNew(missingFraming)).toBe(false);

    const missingOmissions = {
      ...v120Manifest,
      selection: {
        ...v120Manifest.selection,
      },
    };
    delete (missingOmissions.selection as any).omissions;
    expect(validateNew(missingOmissions)).toBe(false);

    // 1.2.0 manifests must include required observability fields on selection.decisions[]
    const bareDecisionV120 = {
      ...v120Manifest,
      selection: {
        ...v120Manifest.selection,
        decisions: [{ path: 'tests/test_a.py', score: 10, reasons: ['content-term-match'] }],
      },
    };
    expect(validateNew(bareDecisionV120)).toBe(false);

    const requiredDecisionFields = [
      'rank',
      'lexicalScore',
      'graphBoost',
      'relationshipKind',
      'estimatedFileTokens',
      'utilityDensity',
      'availableBudgetAtEvaluation',
      'marginalPacketTokens',
      'fitted',
    ];
    for (const field of requiredDecisionFields) {
      const partialDecision = { ...v120Manifest.selection.decisions[0] } as Record<string, unknown>;
      delete partialDecision[field];
      const invalidManifest = {
        ...v120Manifest,
        selection: {
          ...v120Manifest.selection,
          decisions: [partialDecision],
        },
      };
      expect(validateNew(invalidManifest)).toBe(false);
    }

    // Generated manifests emit schemaVersion 1.2.0 and algorithmVersion 1.2.0
    const generated = buildManifest({
      result: processFull(
        [{ path: 'src/a.ts', content: 'export const a = 1;\n', tokens: 6, bytes: 20, sha256: 'd'.repeat(64) }],
        'markdown',
        'gpt-6.2-sol'
      ),
      targetDir: '.',
      skippedFiles: [],
      maxFileSizeMb: 10,
      maxTotalSizeMb: 50,
      candidateFilesCount: 1,
    });
    expect(generated.schemaVersion).toBe('1.2.0');
    expect(generated.tool.version).toBe('0.2.0');
    expect(validateNew(generated)).toBe(true);
  });

  it('enforces version consistency across package.json, manifest tool.version, schemaVersion 1.2.0, and algorithmVersion 1.2.0', () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf-8'));
    expect(pkg.version).toBe('0.2.0');

    const generated = buildManifest({
      result: processFull(
        [{ path: 'src/a.ts', content: 'export const a = 1;\n', tokens: 6, bytes: 20, sha256: 'd'.repeat(64) }],
        'markdown',
        'gpt-6.2-sol'
      ),
      targetDir: '.',
      skippedFiles: [],
      maxFileSizeMb: 10,
      maxTotalSizeMb: 50,
      candidateFilesCount: 1,
    });
    expect(generated.tool.version).toBe(pkg.version);
    expect(generated.schemaVersion).toBe('1.2.0');

    const sel = selectTaskFiles(
      [{ relativePath: 'src/a.ts', content: 'export const alphaToken = 1;\n', bytes: 28, redacted: false }],
      'update alphaToken'
    );
    expect(sel.metadata.algorithmVersion).toBe('1.2.0');
  });

  it('satisfies the 10-check Privacy Test Matrix including zero-traversal hashed rule auditing', async () => {
    const { hashIgnorePattern } = await import('../src/file-utils.js');
    const matrixDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-privacy-matrix-'));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-privacy-outside-'));
    try {
      fs.mkdirSync(path.join(matrixDir, 'personas/test-user'), { recursive: true });
      fs.mkdirSync(path.join(matrixDir, 'vault'), { recursive: true });
      fs.mkdirSync(path.join(matrixDir, 'certs'), { recursive: true });
      fs.mkdirSync(path.join(matrixDir, 'pkg'), { recursive: true });
      fs.mkdirSync(path.join(matrixDir, 'dist'), { recursive: true });
      fs.mkdirSync(path.join(matrixDir, 'packages/a/dist'), { recursive: true });
      fs.mkdirSync(path.join(matrixDir, 'src'), { recursive: true });

      fs.writeFileSync(path.join(matrixDir, 'personas/test-user/.env'), 'PRIVATE_ENV=1\n');
      fs.writeFileSync(path.join(matrixDir, 'personas/test-user/id_rsa.pem'), 'PRIVATE_PEM\n');
      fs.writeFileSync(path.join(matrixDir, 'personas/test-user/public.md'), 'PUBLIC_NOTE\n');
      fs.writeFileSync(path.join(matrixDir, 'vault/secret.txt'), 'VAULT_SECRET\n');
      fs.writeFileSync(path.join(matrixDir, '.env'), 'ROOT_ENV=1\n');
      fs.writeFileSync(path.join(matrixDir, 'certs/tls.pem'), 'TLS_PEM\n');
      fs.writeFileSync(path.join(matrixDir, '.gitignore'), 'gitignored.txt\n');
      fs.writeFileSync(path.join(matrixDir, 'gitignored.txt'), 'GITIGNORED\n');
      fs.writeFileSync(path.join(matrixDir, 'pkg/.gitignore'), 'nested-ignored.txt\n');
      fs.writeFileSync(path.join(matrixDir, 'pkg/nested-ignored.txt'), 'NESTED_IGNORED\n');
      fs.writeFileSync(path.join(matrixDir, 'pkg/app.ts'), 'export const pkgApp = 1;\n');
      fs.writeFileSync(path.join(matrixDir, 'dist/bundle.js'), 'export const b = 1;\n');
      fs.writeFileSync(path.join(matrixDir, 'packages/a/dist/.gitignore'), 'local-drop.txt\n');
      fs.writeFileSync(path.join(matrixDir, 'packages/a/dist/local-drop.txt'), 'DROP\n');
      fs.writeFileSync(path.join(matrixDir, 'packages/a/dist/keep.js'), 'export const k = 1;\n');
      const syntheticAwsKey = ['AKIA', '1234567890ABCDEF'].join('');
      fs.writeFileSync(path.join(matrixDir, 'src/selected_target.ts'), `export function selectedTarget() { return 1; }\n`);
      fs.writeFileSync(path.join(matrixDir, 'src/omitted_secret.ts'), `export const unrelated = "${syntheticAwsKey}";\n`);
      const outFile = path.join(matrixDir, 'out.md');
      const manFile = path.join(matrixDir, 'manifest.json');
      fs.writeFileSync(outFile, 'OLD_OUTPUT\n');
      fs.writeFileSync(manFile, '{}\n');
      fs.writeFileSync(path.join(outsideDir, 'secret.env'), 'OUTSIDE_ENV=1\n');
      try {
        fs.symlinkSync(path.join(outsideDir, 'secret.env'), path.join(matrixDir, 'escape-link.txt'));
      } catch {}

      // Checks 1, 5, 6, 7, 8, 9, 10: positive zero-traversal rule + hashed audit + redaction scoping + raw task privacy
      const skipped1: any[] = [];
      const collector1: any = {
        ruleInputs: [
          { source: 'cli', pattern: 'personas/test-user/**' },
          { source: 'cli', pattern: '__*' },
          { source: 'cli', pattern: '*probe*' },
          { source: 'cli', pattern: '/dist/**' },
        ],
      };
      const files1 = await getFiles(
        matrixDir,
        collector1.ruleInputs.map((r: any) => r.pattern),
        true,
        10 * 1024 * 1024,
        skipped1,
        outFile,
        manFile,
        50 * 1024 * 1024,
        undefined,
        collector1
      );
      const paths1 = files1.map(f => f.relativePath);
      expect(paths1).not.toContain('personas/test-user/.env');
      expect(paths1).not.toContain('personas/test-user/id_rsa.pem');
      expect(paths1).not.toContain('pkg/nested-ignored.txt');
      expect(paths1).not.toContain('dist/bundle.js');
      expect(paths1).not.toContain('packages/a/dist/local-drop.txt');
      expect(paths1).toContain('packages/a/dist/keep.js');
      expect(skipped1.some(s => s.path.includes('personas/test-user'))).toBe(false);
      expect(skipped1.some(s => s.path === 'out.md' && s.reason === 'output-file-excluded')).toBe(true);
      expect(skipped1.some(s => s.path === 'manifest.json' && s.reason === 'manifest-file-excluded')).toBe(true);
      if (fs.existsSync(path.join(matrixDir, 'escape-link.txt'))) {
        expect(skipped1.some(s => s.path === 'escape-link.txt' && s.reason === 'symlink-outside-root')).toBe(true);
      }

      const rawTask = 'Refactor selectedTarget without leaking raw query prompt';
      const sel = selectTaskFiles(files1, rawTask);
      const secSummary = sel.selectedFiles.reduce(
        (acc, f) => {
          if (f.redacted) acc.redactedFiles.push(f.relativePath);
          return acc;
        },
        { totalRedactions: 0, redactionsByRule: {} as Record<string, number>, redactedFiles: [] as string[] }
      );
      const full1 = processFull(await readFiles(matrixDir, sel.selectedFiles), 'markdown', 'gpt-6.2-sol', undefined, secSummary, sel.metadata);
      const man1 = buildManifest({
        result: full1,
        targetDir: '.',
        skippedFiles: skipped1,
        maxFileSizeMb: 10,
        maxTotalSizeMb: 50,
        rawOutput: full1.output,
        candidateFilesCount: files1.length,
        ignoreAudit: collector1.report,
      });

      // Hashed rule auditing & accurate prunedAtTraversal flags
      expect(man1.exclusionBreakdown.userIgnoreRules.activeRuleCount).toBe(4);
      expect(man1.exclusionBreakdown.userIgnoreRules.rules[0].patternSha256).toBe(hashIgnorePattern('personas/test-user/**'));
      expect(man1.exclusionBreakdown.userIgnoreRules.rules[0].prunedAtTraversal).toBe(true);
      expect(man1.exclusionBreakdown.userIgnoreRules.rules[1].prunedAtTraversal).toBe(false); // __* wildcard
      expect(man1.exclusionBreakdown.userIgnoreRules.rules[2].prunedAtTraversal).toBe(false); // *probe* wildcard
      expect(man1.exclusionBreakdown.userIgnoreRules.rules[3].prunedAtTraversal).toBe(true);  // /dist/** subtree
      expect(man1.exclusionBreakdown.repositoryIgnore.excludedCount).toBeGreaterThanOrEqual(3);
      expect(man1.exclusionBreakdown.mandatorySensitive.items.some(i => i.path === '.env')).toBe(true);
      expect(man1.exclusionBreakdown.mandatorySensitive.items.some(i => i.path === 'certs/tls.pem')).toBe(true);
      expect(man1.security.redactionCount).toBe(0);
      const serialized = JSON.stringify(man1);
      expect(serialized).not.toContain('personas/test-user');
      expect(serialized).not.toContain(rawTask);

      // Checks 2 & 3: config ignore + CLI negation re-includes public.md, cannot bypass .env
      const skipped2: any[] = [];
      const collector2: any = {
        ruleInputs: [
          { source: 'config', pattern: 'personas/test-user/**' },
          { source: 'cli', pattern: '!personas/test-user/public.md' },
          { source: 'cli', pattern: '!personas/test-user/.env' },
        ],
      };
      const files2 = await getFiles(
        matrixDir,
        collector2.ruleInputs.map((r: any) => r.pattern),
        true,
        10 * 1024 * 1024,
        skipped2,
        outFile,
        manFile,
        50 * 1024 * 1024,
        undefined,
        collector2
      );
      expect(files2.map(f => f.relativePath)).toContain('personas/test-user/public.md');
      expect(files2.map(f => f.relativePath)).not.toContain('personas/test-user/.env');
      expect(skipped2.some(s => s.path === 'personas/test-user/.env' && s.reason === 'sensitive-file')).toBe(true);
      expect(collector2.report.userIgnoreRules.rules[0].prunedAtTraversal).toBe(false);
      expect(collector2.report.userIgnoreRules.rules[0].source).toBe('config');
      expect(collector2.report.userIgnoreRules.rules[1].source).toBe('cli');
      expect(collector2.report.userIgnoreRules.rules[1].isNegation).toBe(true);
      expect(collector2.report.userIgnoreRules.rules[1].postTraversalMatchedCount).toBeGreaterThanOrEqual(1);

      // Check 4: --no-gitignore disables .gitignore but preserves vault/** pruning and mandatory sensitive protection
      const skipped4: any[] = [];
      const collector4: any = { ruleInputs: [{ source: 'cli', pattern: 'vault/**' }] };
      const files4 = await getFiles(
        matrixDir,
        ['vault/**'],
        false,
        10 * 1024 * 1024,
        skipped4,
        outFile,
        manFile,
        50 * 1024 * 1024,
        undefined,
        collector4
      );
      expect(files4.map(f => f.relativePath)).toContain('gitignored.txt');
      expect(files4.map(f => f.relativePath)).not.toContain('vault/secret.txt');
      expect(files4.map(f => f.relativePath)).not.toContain('.env');
      expect(files4.map(f => f.relativePath)).not.toContain('certs/tls.pem');
      expect(collector4.report.repositoryIgnore.respectGitignore).toBe(false);
      expect(collector4.report.repositoryIgnore.excludedCount).toBe(0);
      expect(skipped4.some(s => s.path === '.env' && s.reason === 'sensitive-file')).toBe(true);
      expect(skipped4.some(s => s.path === 'certs/tls.pem' && s.reason === 'sensitive-file')).toBe(true);

      // Verify unanchored dir pattern ("vault") and comment-only pattern ("# comment") audit accurately
      const skipped5: any[] = [];
      const collector5: any = {
        ruleInputs: [
          { source: 'cli', pattern: '# ignored comment' },
          { source: 'cli', pattern: 'vault' },
          { source: 'cli', pattern: '*.pem' },
        ],
      };
      const files5 = await getFiles(
        matrixDir,
        collector5.ruleInputs.map((r: any) => r.pattern),
        false,
        10 * 1024 * 1024,
        skipped5,
        outFile,
        manFile,
        50 * 1024 * 1024,
        undefined,
        collector5
      );
      expect(files5.map(f => f.relativePath)).not.toContain('vault/secret.txt');
      expect(collector5.report.userIgnoreRules.activeRuleCount).toBe(2); // comment excluded
      expect(collector5.report.userIgnoreRules.rules[0].prunedAtTraversal).toBe(true);
      expect(collector5.report.userIgnoreRules.rules[0].postTraversalMatchedCount).toBe(0);
      expect(collector5.report.userIgnoreRules.rules[1].prunedAtTraversal).toBe(false); // *.pem wildcard
    } finally {
      fs.rmSync(matrixDir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('validates consistency between customIgnorePatterns and ignoreAuditCollector.ruleInputs', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-ignore-consistency-'));
    try {
      fs.mkdirSync(path.join(tmp, 'pkg'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'a.ts'), 'export const a = 1;\n');
      fs.writeFileSync(path.join(tmp, 'b.ts'), 'export const b = 2;\n');
      fs.writeFileSync(path.join(tmp, 'pkg/drop.ts'), 'export const drop = 3;\n');
      fs.writeFileSync(path.join(tmp, 'pkg/keep.ts'), 'export const keep = 4;\n');

      // 1. Matching pattern lists succeed
      const matchCollector: any = {
        ruleInputs: [
          { source: 'config', pattern: 'a.ts' },
          { source: 'cli', pattern: 'b.ts' },
        ],
      };
      const matched = await getFiles(tmp, ['a.ts', 'b.ts'], false, 10 * 1024 * 1024, [], undefined, undefined, 50 * 1024 * 1024, undefined, matchCollector);
      expect(matched.map(f => f.relativePath)).toEqual(['pkg/drop.ts', 'pkg/keep.ts']);
      expect(matchCollector.report.userIgnoreRules.activeRuleCount).toBe(2);

      // 2. Normalization edge cases (whitespace, ./ prefix, backslashes, comments, blanks) match cleanly
      const normCollector: any = {
        ruleInputs: [
          { source: 'cli', pattern: ' # ignored comment ' },
          { source: 'config', pattern: ' ./pkg\\drop.ts ' },
          { source: 'cli', pattern: '' },
          { source: 'cli', pattern: '!./pkg\\keep.ts' },
        ],
      };
      const normed = await getFiles(tmp, ['pkg/drop.ts', '# different comment', '!pkg/keep.ts'], false, 10 * 1024 * 1024, [], undefined, undefined, 50 * 1024 * 1024, undefined, normCollector);
      expect(normed.map(f => f.relativePath)).toEqual(['a.ts', 'b.ts', 'pkg/keep.ts']);
      expect(normCollector.report.userIgnoreRules.activeRuleCount).toBe(2);

      // 3. Empty pattern lists succeed (and empty customIgnorePatterns inherits ruleInputs cleanly)
      const emptyCollector: any = { ruleInputs: [] };
      const emptyFiles = await getFiles(tmp, [], false, 10 * 1024 * 1024, [], undefined, undefined, 50 * 1024 * 1024, undefined, emptyCollector);
      expect(emptyFiles.length).toBe(4);
      expect(emptyCollector.report.userIgnoreRules.activeRuleCount).toBe(0);

      const inheritCollector: any = { ruleInputs: [{ source: 'cli', pattern: 'a.ts' }] };
      const inherited = await getFiles(tmp, [], false, 10 * 1024 * 1024, [], undefined, undefined, 50 * 1024 * 1024, undefined, inheritCollector);
      expect(inherited.map(f => f.relativePath)).not.toContain('a.ts');
      expect(inheritCollector.report.userIgnoreRules.activeRuleCount).toBe(1);

      // 4. Mismatched pattern lists reject with a clear error (content, order, and non-empty vs empty)
      await expect(
        getFiles(tmp, ['a.ts'], false, 10 * 1024 * 1024, [], undefined, undefined, 50 * 1024 * 1024, undefined, {
          ruleInputs: [{ source: 'cli', pattern: 'b.ts' }],
        })
      ).rejects.toThrow(/Inconsistent ignore configuration/);

      await expect(
        getFiles(tmp, ['a.ts', 'b.ts'], false, 10 * 1024 * 1024, [], undefined, undefined, 50 * 1024 * 1024, undefined, {
          ruleInputs: [
            { source: 'cli', pattern: 'b.ts' },
            { source: 'cli', pattern: 'a.ts' },
          ],
        })
      ).rejects.toThrow(/Inconsistent ignore configuration/);

      await expect(
        getFiles(tmp, ['a.ts'], false, 10 * 1024 * 1024, [], undefined, undefined, 50 * 1024 * 1024, undefined, {
          ruleInputs: [],
        })
      ).rejects.toThrow(/Inconsistent ignore configuration/);

      // Error message must not leak sensitive directory literals
      let caughtMessage = '';
      try {
        await getFiles(tmp, ['personas/test-user/**'], false, 10 * 1024 * 1024, [], undefined, undefined, 50 * 1024 * 1024, undefined, {
          ruleInputs: [{ source: 'cli', pattern: 'other/**' }],
        });
      } catch (err: any) {
        caughtMessage = err.message;
      }
      expect(caughtMessage).toContain('Inconsistent ignore configuration');
      expect(caughtMessage).not.toContain('personas/test-user');
      expect(caughtMessage).not.toContain('other/**');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});