import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawnSync, execSync } from 'child_process';

describe('CodeWinnow E2E CLI Tests', () => {
  let testDir: string;
  const projectRoot = path.resolve(__dirname, '..');
  const cliPath = path.resolve(projectRoot, 'dist/index.mjs');

  beforeAll(() => {
    // Ensure the latest dist/index.mjs is built before running E2E tests
    if (!fs.existsSync(cliPath)) {
      execSync('npm run build', { cwd: projectRoot, stdio: 'pipe' });
    }

    // Set up a clean temporary test workspace
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-e2e-'));

    // Create sample source files
    fs.writeFileSync(path.join(testDir, 'index.ts'), 'export const hello = "world";\n');
    fs.writeFileSync(path.join(testDir, 'utils.ts'), 'export function add(a: number, b: number) { return a + b; }\n');
    fs.writeFileSync(path.join(testDir, 'secret.env'), 'SECRET_KEY=12345\n');
    fs.writeFileSync(path.join(testDir, '.gitignore'), 'secret.env\n*.ignored\n');
    fs.writeFileSync(path.join(testDir, 'temp.ignored'), 'should be ignored\n');
  });

  afterAll(() => {
    if (testDir && fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should display CLI help with --help flag', () => {
    const result = spawnSync(process.execPath, [cliPath, '--help'], {
      cwd: testDir,
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Usage: codewinnow');
    expect(result.stdout).toContain('--dry-run');
    expect(result.stdout).toContain('--output');
  });

  it('should display version with --version flag', () => {
    const result = spawnSync(process.execPath, [cliPath, '--version'], {
      cwd: testDir,
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('0.2.0');
  });

  it('should execute --dry-run and output correct summary without writing files', () => {
    const result = spawnSync(process.execPath, [cliPath, '--dry-run'], {
      cwd: testDir,
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);
    const output = result.stdout;

    // Verify dry run summary header
    expect(output).toContain('Dry Run Summary');

    // Verify included files
    const includedSection = output.split('Totals & Accounting:')[0];
    expect(includedSection).toContain('index.ts');
    expect(includedSection).toContain('utils.ts');

    // Verify ignored and sensitive files are not in the included section
    expect(includedSection).not.toContain('secret.env');
    expect(includedSection).not.toContain('temp.ignored');

    // Verify sensitive file is reported in skipped files summary
    expect(output).toContain('Mandatory sensitive file protection');
    expect(output).toContain('secret.env');

    // Verify totals and cost estimations
    expect(output).toContain('Total tokens (cl100k_base):');
    expect(output).toContain('Estimated input cost (proxy for GPT-6.2 Sol):');
    expect(output).toContain('Token counts are computed under cl100k_base for the exported context packet only.');
  });

  it('should run standard command and output formatted Markdown to stdout', () => {
    const result = spawnSync(process.execPath, [cliPath], {
      cwd: testDir,
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);
    const stdout = result.stdout;

    // Verify markdown boundaries and contents
    expect(stdout).toContain('--- FILE: index.ts ---');
    expect(stdout).toContain('export const hello = "world";');
    expect(stdout).toContain('--- END FILE ---');

    expect(stdout).toContain('--- FILE: utils.ts ---');
    expect(stdout).toContain('export function add(a: number, b: number)');
    expect(stdout).toContain('--- END FILE ---');

    // Verify ignored files are absent
    expect(stdout).not.toContain('SECRET_KEY=12345');
    expect(stdout).not.toContain('temp.ignored');
  });

  it('should support --format xml and output Anthropic Claude prompt style XML', () => {
    const result = spawnSync(process.execPath, [cliPath, '--format', 'xml'], {
      cwd: testDir,
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);
    const stdout = result.stdout;

    expect(stdout).toContain('<documents>');
    expect(stdout).toContain('<source>index.ts</source>');
    expect(stdout).toContain('<document_content>');
    expect(stdout).toContain('export const hello = "world";');
    expect(stdout).toContain('</document_content>');
    expect(stdout).toContain('</documents>');
  });

  it('should support --model for Claude Sonnet 5.5 and DeepSeek V4.1 Flash cost estimations and reject retired models', () => {
    const claudeResult = spawnSync(process.execPath, [cliPath, '--dry-run', '--model', 'claude-sonnet-5-5'], {
      cwd: testDir,
      encoding: 'utf-8',
    });

    expect(claudeResult.status).toBe(0);
    expect(claudeResult.stdout).toContain('Claude Sonnet 5.5');
    expect(claudeResult.stdout).toContain('$2/1M input tokens');

    const deepseekResult = spawnSync(process.execPath, [cliPath, '--dry-run', '--model', 'deepseek-flash'], {
      cwd: testDir,
      encoding: 'utf-8',
    });

    expect(deepseekResult.status).toBe(0);
    expect(deepseekResult.stdout).toContain('DeepSeek V4.1 Flash');
    expect(deepseekResult.stdout).toContain('$0.3/1M input tokens, peak cache-miss');

    const deepseekAliasResult = spawnSync(process.execPath, [cliPath, '--dry-run', '--model', 'deepseek-v4.1-flash'], {
      cwd: testDir,
      encoding: 'utf-8',
    });

    expect(deepseekAliasResult.status).toBe(0);
    expect(deepseekAliasResult.stdout).toContain('DeepSeek V4.1 Flash');

    const retiredResult = spawnSync(process.execPath, [cliPath, '--dry-run', '--model', 'gpt-4'], {
      cwd: testDir,
      encoding: 'utf-8',
    });
    expect(retiredResult.status).not.toBe(0);
    expect(retiredResult.stderr).toContain('Unknown model');
  });

  it('should respect .codewinnowrc configuration file', () => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-cfg-test-'));
    fs.writeFileSync(path.join(configDir, 'code.ts'), 'export const code = 1;');
    fs.writeFileSync(path.join(configDir, 'test.spec.ts'), 'test code;');
    // .codewinnowrc with JSON configuration
    fs.writeFileSync(path.join(configDir, '.codewinnowrc'), JSON.stringify({
      ignore: ['*.spec.ts'],
      format: 'xml',
      model: 'deepseek',
    }));

    const result = spawnSync(process.execPath, [cliPath, '--dry-run'], {
      cwd: configDir,
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('XML format');
    expect(result.stdout).toContain('DeepSeek V4.1 Flash');
    expect(result.stdout).toContain('code.ts');
    expect(result.stdout).not.toContain('test.spec.ts');

    fs.rmSync(configDir, { recursive: true, force: true });
  });

  it('should respect legacy .ctxforgerc configuration file as fallback', () => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-legacy-cfg-test-'));
    fs.writeFileSync(path.join(configDir, 'code.ts'), 'export const code = 1;');
    fs.writeFileSync(path.join(configDir, 'test.spec.ts'), 'test code;');
    // .ctxforgerc with JSON configuration
    fs.writeFileSync(path.join(configDir, '.ctxforgerc'), JSON.stringify({
      ignore: ['*.spec.ts'],
      format: 'xml',
      model: 'deepseek',
    }));

    const result = spawnSync(process.execPath, [cliPath, '--dry-run'], {
      cwd: configDir,
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('XML format');
    expect(result.stdout).toContain('DeepSeek V4.1 Flash');
    expect(result.stdout).toContain('code.ts');
    expect(result.stdout).not.toContain('test.spec.ts');

    fs.rmSync(configDir, { recursive: true, force: true });
  });

  it('should save output to a file with -o flag and exclude the output file from context', () => {
    const outputFile = 'context-output.md';
    const outputPath = path.join(testDir, outputFile);

    const result = spawnSync(process.execPath, [cliPath, '-o', outputFile], {
      cwd: testDir,
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`Output written to ${outputFile}`);
    expect(result.stdout).toContain('Pricing rate: $2/1M input tokens (OpenAI, verified 2026-12-01)');

    // Verify output file exists and has content
    expect(fs.existsSync(outputPath)).toBe(true);
    const content = fs.readFileSync(outputPath, 'utf-8');

    expect(content).toContain('--- FILE: index.ts ---');
    expect(content).toContain('--- FILE: utils.ts ---');

    // The output file itself must not be included inside the generated context
    expect(content).not.toContain(`--- FILE: ${outputFile} ---`);
  });

  it('should support -c / --copy flag to copy context', () => {
    const result = spawnSync(process.execPath, [cliPath, '-c', '-o', 'copied-test.md'], {
      cwd: testDir,
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);
  });

  it('should fail with exit code 1 when target path does not exist', () => {
    const nonExistentPath = path.join(testDir, 'does-not-exist');
    const result = spawnSync(process.execPath, [cliPath, nonExistentPath], {
      cwd: testDir,
      encoding: 'utf-8',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('does not exist');
  });

  it('should fail with exit code 1 when --max-file-size is invalid', () => {
    const result = spawnSync(process.execPath, [cliPath, '--max-file-size', 'invalid'], {
      cwd: testDir,
      encoding: 'utf-8',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Invalid --max-file-size');
  });

  it('should fail with exit code 1 when --format is invalid', () => {
    const result = spawnSync(process.execPath, [cliPath, '--format', 'yaml'], {
      cwd: testDir,
      encoding: 'utf-8',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Invalid --format: must be 'markdown' or 'xml'");
  });

  it('should fail with exit code 1 when --model is unknown', () => {
    const result = spawnSync(process.execPath, [cliPath, '--model', 'invalid-model'], {
      cwd: testDir,
      encoding: 'utf-8',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Unknown model "invalid-model"');
  });

  it('should preserve stdout purity: stdout contains ONLY the artifact in stdout export mode', () => {
    const result = spawnSync(process.execPath, [cliPath], {
      cwd: testDir,
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);
    const stdout = result.stdout;
    const stderr = result.stderr;

    // Stdout must start directly with file framing
    expect(stdout.trimStart().startsWith('--- FILE:')).toBe(true);

    // Logs, spinners, and skipped summaries must be on stderr, not stdout
    expect(stdout).not.toContain('Context generated:');
    expect(stdout).not.toContain('⚠️  Skipped Files:');
    expect(stderr).toContain('Context generated:');
    expect(stderr).toContain('Skipped Files:');
  });

  it('should generate machine-readable JSON manifest with --manifest', () => {
    const manifestFile = 'test-manifest.json';
    const manifestPath = path.join(testDir, manifestFile);

    const result = spawnSync(process.execPath, [cliPath, '-o', 'manifest-out.md', '--manifest', manifestFile], {
      cwd: testDir,
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);
    expect(fs.existsSync(manifestPath)).toBe(true);

    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    expect(parsed.schemaVersion).toBe('1.2.0');
    expect(parsed.tool.name).toBe('codewinnow');
    expect(parsed.tokenAccounting.tokenizer).toBe('cl100k_base');
    expect(parsed.exclusionBreakdown).toBeDefined();
    expect(Array.isArray(parsed.files)).toBe(true);
    expect(parsed.exclusions).toBeDefined();

    // Verify manifest file is not included inside the output context
    const outputContent = fs.readFileSync(path.join(testDir, 'manifest-out.md'), 'utf-8');
    expect(outputContent).not.toContain(manifestFile);

    fs.unlinkSync(manifestPath);
    fs.unlinkSync(path.join(testDir, 'manifest-out.md'));
  });

  it('should enforce hard --max-output-tokens limit and fail safely without writing output', () => {
    const blockedOutput = path.join(testDir, 'blocked-budget.md');

    // Run with 10 token budget (content is ~46 tokens)
    const result = spawnSync(process.execPath, [cliPath, '-o', 'blocked-budget.md', '--max-output-tokens', '10'], {
      cwd: testDir,
      encoding: 'utf-8',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Output context exceeds token budget');
    expect(fs.existsSync(blockedOutput)).toBe(false);
  });

  it('should redact embedded credentials in exported artifact without altering source files', () => {
    const secretSource = path.join(testDir, 'source-with-secret.ts');
    const syntheticApiKey = ['AKIA', '1234567890ABCDEF'].join('');
    const rawContent = `export const apiKey = "${syntheticApiKey}";\nexport const user = "alice";\n`;
    fs.writeFileSync(secretSource, rawContent);

    const result = spawnSync(process.execPath, [cliPath, '-o', 'redacted-context.md'], {
      cwd: testDir,
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);

    // Read generated artifact
    const artifact = fs.readFileSync(path.join(testDir, 'redacted-context.md'), 'utf-8');
    expect(artifact).not.toContain(syntheticApiKey);
    expect(artifact).toContain('[REDACTED SECRET: aws-access-key-id]');
    expect(artifact).toContain('export const user = "alice";');

    // Source file on disk MUST NOT be modified
    const diskContent = fs.readFileSync(secretSource, 'utf-8');
    expect(diskContent).toBe(rawContent);

    fs.unlinkSync(secretSource);
    fs.unlinkSync(path.join(testDir, 'redacted-context.md'));
  });

  it('should pass packaged-tarball consumer smoke test: clean consumer install and CLI invocation', () => {
    // 1. Pack the package into a tarball
    const packResult = execSync('npm pack', { cwd: projectRoot, encoding: 'utf-8' });
    const tarballName = packResult.trim().split('\n').pop()!.trim();
    const tarballPath = path.resolve(projectRoot, tarballName);
    expect(fs.existsSync(tarballPath)).toBe(true);

    // 2. Set up a fresh isolated consumer directory
    const consumerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-consumer-'));
    try {
      // 3. Initialize package.json and install tarball
      fs.writeFileSync(path.join(consumerDir, 'package.json'), JSON.stringify({ name: 'consumer-app', private: true }));
      execSync(`npm install "${tarballPath}"`, { cwd: consumerDir, stdio: 'pipe' });

      // Create dummy project files in consumerDir
      fs.writeFileSync(path.join(consumerDir, 'src-sample.ts'), 'export const active = true;\n');

      // 4. Test npx codewinnow --version
      const versionResult = spawnSync('npx', ['codewinnow', '--version'], { cwd: consumerDir, encoding: 'utf-8' });
      expect(versionResult.status).toBe(0);
      expect(versionResult.stdout.trim()).toBe('0.2.0');

      // 5. Test npx codewinnow --help
      const helpResult = spawnSync('npx', ['codewinnow', '--help'], { cwd: consumerDir, encoding: 'utf-8' });
      expect(helpResult.status).toBe(0);
      expect(helpResult.stdout).toContain('Usage: codewinnow');

      // 6. Test npx codewinnow --dry-run
      const dryRunResult = spawnSync('npx', ['codewinnow', '--dry-run'], { cwd: consumerDir, encoding: 'utf-8' });
      expect(dryRunResult.status).toBe(0);
      expect(dryRunResult.stdout).toContain('Dry Run Summary');

      // 7. Test npx codewinnow -o output.md --manifest manifest.json
      const runResult = spawnSync('npx', ['codewinnow', '-o', 'output.md', '--manifest', 'manifest.json'], { cwd: consumerDir, encoding: 'utf-8' });
      expect(runResult.status).toBe(0);
      expect(fs.existsSync(path.join(consumerDir, 'output.md'))).toBe(true);
      expect(fs.existsSync(path.join(consumerDir, 'manifest.json'))).toBe(true);

      const manifestContent = JSON.parse(fs.readFileSync(path.join(consumerDir, 'manifest.json'), 'utf-8'));
      expect(manifestContent.schemaVersion).toBe('1.2.0');
      expect(manifestContent.tool.name).toBe('codewinnow');
      expect(manifestContent.artifact.sha256).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      // Clean up consumerDir and tarball
      if (fs.existsSync(consumerDir)) {
        fs.rmSync(consumerDir, { recursive: true, force: true });
      }
      if (fs.existsSync(tarballPath)) {
        fs.unlinkSync(tarballPath);
      }
    }
  });

  describe('Task-Aware CLI Options (--task, --explain-selection)', () => {
    let taskTestDir: string;

    beforeAll(() => {
      taskTestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-task-e2e-'));
      // Create a small multi-file repository
      fs.writeFileSync(path.join(taskTestDir, 'index.ts'), 'export * from "./crypto.js";\nexport * from "./unrelated.js";\n');
      fs.writeFileSync(path.join(taskTestDir, 'crypto.ts'), 'export function verifyPassword(pwd: string, hash: string) { return pwd === hash; }\n');
      fs.writeFileSync(path.join(taskTestDir, 'unrelated.ts'), 'export const greeting = "hello world from unrelated feature";\n');
      fs.writeFileSync(path.join(taskTestDir, 'config.ts'), 'export const appConfig = { port: 8080 };\n');
    });

    afterAll(() => {
      if (taskTestDir && fs.existsSync(taskTestDir)) {
        fs.rmSync(taskTestDir, { recursive: true, force: true });
      }
    });

    it('should select relevant files and omit unrelated files when --task is provided', () => {
      const outFile = path.join(taskTestDir, 'task-output.md');
      const manifestFile = path.join(taskTestDir, 'task-manifest.json');

      const result = spawnSync(process.execPath, [
        cliPath,
        taskTestDir,
        '--task', 'verify password in crypto module',
        '-o', outFile,
        '--manifest', manifestFile,
      ], {
        encoding: 'utf-8',
      });

      expect(result.status).toBe(0);
      expect(fs.existsSync(outFile)).toBe(true);
      expect(fs.existsSync(manifestFile)).toBe(true);

      const outputContent = fs.readFileSync(outFile, 'utf-8');
      expect(outputContent).toContain('crypto.ts');
      expect(outputContent).not.toContain('unrelated.ts');

      const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf-8'));
      expect(manifest.selection).toBeDefined();
      expect(manifest.selection.selectionMode).toBe('task-aware');
      expect(manifest.selection.algorithmVersion).toBe('1.4.0');
      expect(manifest.selection.taskQueryHash).toMatch(/^[a-f0-9]{64}$/);
      expect(manifest.selection.candidateCount).toBeGreaterThanOrEqual(3);
      expect(manifest.selection.selectedCount).toBeGreaterThan(0);
      expect(manifest.selection.omittedCount).toBe(manifest.selection.omissions.length);
      expect(manifest.selection.selectedCount + manifest.selection.omittedCount).toBe(manifest.selection.candidateCount);

      const selectedPaths = manifest.selection.decisions.map((d: any) => d.path);
      expect(selectedPaths).toContain('crypto.ts');
      expect(selectedPaths).not.toContain('unrelated.ts');
    });

    it('should display explanation on stderr without contaminating stdout when --explain-selection is used', () => {
      const result = spawnSync(process.execPath, [
        cliPath,
        taskTestDir,
        '--task', 'verify password in crypto module',
        '--explain-selection',
        '--dry-run',
      ], {
        encoding: 'utf-8',
      });

      expect(result.status).toBe(0);
      expect(result.stderr).toContain('Task-Aware Context Selection Explanation');
      expect(result.stderr).toContain('Selected Files and Deterministic Reasons:');
      expect(result.stderr).toContain('Omitted Candidates Summary:');
      expect(result.stderr).toContain('crypto.ts');
      expect(result.stdout).not.toContain('Task-Aware Context Selection Explanation');
      expect(result.stdout).toContain('Dry Run Summary');
    });

    it('should reject --explain-selection when --task is omitted', () => {
      const result = spawnSync(process.execPath, [
        cliPath,
        taskTestDir,
        '--explain-selection',
      ], {
        encoding: 'utf-8',
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Error: --explain-selection requires --task');
    });

    it('should reject empty or whitespace task descriptions', () => {
      const result1 = spawnSync(process.execPath, [
        cliPath,
        taskTestDir,
        '--task', '',
      ], {
        encoding: 'utf-8',
      });

      expect(result1.status).toBe(1);
      expect(result1.stderr).toContain('Error: Task description cannot be empty or whitespace');

      const result2 = spawnSync(process.execPath, [
        cliPath,
        taskTestDir,
        '--task', '    ',
      ], {
        encoding: 'utf-8',
      });

      expect(result2.status).toBe(1);
      expect(result2.stderr).toContain('Error: Task description cannot be empty or whitespace');
    });

    it('should fail closed when task produces zero matching files', () => {
      const result = spawnSync(process.execPath, [
        cliPath,
        taskTestDir,
        '--task', 'quantum gravitational neutrino oscillation',
      ], {
        encoding: 'utf-8',
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Error:');
    });

    it('should enforce hard token budget and fail when budget cannot be met', () => {
      const result = spawnSync(process.execPath, [
        cliPath,
        taskTestDir,
        '--task', 'verify password in crypto module',
        '--max-output-tokens', '2',
      ], {
        encoding: 'utf-8',
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Error:');
    });
  });

  describe('Privacy Exclusions & Task-Aware Manifest Accounting E2E (Issues 1 & 3)', () => {
    let e2ePrivacyDir: string;

    beforeAll(() => {
      e2ePrivacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-e2e-privacy-'));
      fs.mkdirSync(path.join(e2ePrivacyDir, 'personas/test-user'), { recursive: true });
      fs.mkdirSync(path.join(e2ePrivacyDir, 'clients/example'), { recursive: true });
      fs.mkdirSync(path.join(e2ePrivacyDir, 'internal/strategy'), { recursive: true });
      fs.mkdirSync(path.join(e2ePrivacyDir, 'internal/.hidden-dir'), { recursive: true });
      fs.mkdirSync(path.join(e2ePrivacyDir, 'src'), { recursive: true });

      fs.writeFileSync(path.join(e2ePrivacyDir, 'personas/test-user/private-notes.md'), 'SYNTHETIC_PRIVATE_RANKER_NOTES\n');
      fs.writeFileSync(path.join(e2ePrivacyDir, 'personas/test-user/.env'), 'SYNTHETIC_IGNORED_ENV=secret\n');
      fs.writeFileSync(path.join(e2ePrivacyDir, 'personas/test-user/key.pem'), 'SYNTHETIC_IGNORED_PEM\n');
      fs.writeFileSync(path.join(e2ePrivacyDir, 'clients/example/private-contract.md'), 'SYNTHETIC_CLIENT_CONTRACT\n');
      fs.writeFileSync(path.join(e2ePrivacyDir, 'internal/strategy/roadmap.md'), 'SYNTHETIC_INTERNAL_ROADMAP\n');
      fs.writeFileSync(path.join(e2ePrivacyDir, 'internal/.hidden-dir/secret.txt'), 'SYNTHETIC_HIDDEN_FILE\n');
      fs.writeFileSync(path.join(e2ePrivacyDir, 'src/ranker.ts'), 'export function rankCoverage(items: string[]) { return items; }\n');
      fs.writeFileSync(path.join(e2ePrivacyDir, 'src/utils.ts'), 'export const helper = 1;\n');
      fs.writeFileSync(path.join(e2ePrivacyDir, '.env'), 'SYNTHETIC_SECRET=abc\n');
      fs.writeFileSync(path.join(e2ePrivacyDir, '.gitignore'), 'ignored-by-git.txt\n');
      fs.writeFileSync(path.join(e2ePrivacyDir, 'ignored-by-git.txt'), 'GITIGNORED_ONLY\n');
    });

    afterAll(() => {
      if (e2ePrivacyDir && fs.existsSync(e2ePrivacyDir)) {
        fs.rmSync(e2ePrivacyDir, { recursive: true, force: true });
      }
    });

    it('should exclude user-defined privacy directories via CLI --ignore even with --no-gitignore and reconcile task-aware manifest counts', () => {
      const outPath = path.join(e2ePrivacyDir, 'out-cli.md');
      const manifestPath = path.join(e2ePrivacyDir, 'manifest-cli.json');

      const result = spawnSync(process.execPath, [
        cliPath,
        e2ePrivacyDir,
        '--ignore', 'personas/test-user/**,clients/example/**,internal/**',
        '--no-gitignore',
        '--task', 'update ranker coverage',
        '-o', outPath,
        '--manifest', manifestPath,
      ], {
        encoding: 'utf-8',
      });

      expect(result.status).toBe(0);
      expect(result.stdout).not.toContain('personas/test-user/.env');
      expect(result.stdout).not.toContain('personas/test-user/key.pem');
      const output = fs.readFileSync(outPath, 'utf-8');
      expect(output).toContain('src/ranker.ts');
      expect(output).not.toContain('SYNTHETIC_PRIVATE_RANKER_NOTES');
      expect(output).not.toContain('SYNTHETIC_CLIENT_CONTRACT');
      expect(output).not.toContain('SYNTHETIC_INTERNAL_ROADMAP');
      expect(output).not.toContain('SYNTHETIC_HIDDEN_FILE');
      expect(output).not.toContain('SYNTHETIC_SECRET');

      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
      const manifestPaths = manifest.files.map((f: any) => f.path);
      expect(manifestPaths).toContain('src/ranker.ts');
      expect(manifestPaths).not.toContain('personas/test-user/private-notes.md');
      expect(manifestPaths).not.toContain('clients/example/private-contract.md');
      expect(manifestPaths).not.toContain('internal/strategy/roadmap.md');
      expect(manifestPaths).not.toContain('internal/.hidden-dir/secret.txt');

      // With --no-gitignore, validated candidates = src/ranker.ts, src/utils.ts, ignored-by-git.txt (3)
      expect(manifest.metrics.candidateFilesScanned).toBe(3);
      expect(manifest.selection.candidateCount).toBe(3);
      expect(manifest.metrics.includedFilesCount).toBe(manifest.files.length);
      expect(manifest.selection.selectedCount).toBe(manifest.files.length);
      // Only root .env is recorded as sensitive-file; ignored personas/test-user/.env and key.pem do NOT leak
      expect(manifest.schemaVersion).toBe('1.2.0');
      expect(manifest.metrics.excludedFilesCount).toBe(manifest.exclusions.items.length);
      expect(manifest.exclusions.countsByReason['sensitive-file']).toBe(1);
      expect(manifest.exclusions.items).toEqual([{ path: '.env', reason: 'sensitive-file' }]);
      expect(manifest.exclusionBreakdown.mandatorySensitive.items).toEqual([{ path: '.env', reason: 'sensitive-file' }]);
      expect(manifest.exclusionBreakdown.userIgnoreRules.activeRuleCount).toBe(3);
      expect(manifest.exclusionBreakdown.userIgnoreRules.rules.every((r: any) => r.prunedAtTraversal === true)).toBe(true);
      expect(JSON.stringify(manifest)).not.toContain('personas/test-user');

      fs.unlinkSync(outPath);
      fs.unlinkSync(manifestPath);
    });

    it('should exclude user-defined privacy directories via .codewinnowrc configuration', () => {
      const rcPath = path.join(e2ePrivacyDir, '.codewinnowrc');
      const outPath = path.join(e2ePrivacyDir, 'out-rc.md');
      const manifestPath = path.join(e2ePrivacyDir, 'manifest-rc.json');

      fs.writeFileSync(rcPath, JSON.stringify({
        ignore: ['personas/test-user/**', 'clients/example/**', 'internal/**'],
      }));

      const result = spawnSync(process.execPath, [
        cliPath,
        e2ePrivacyDir,
        '-o', outPath,
        '--manifest', manifestPath,
      ], {
        encoding: 'utf-8',
      });

      expect(result.status).toBe(0);
      expect(result.stdout).not.toContain('personas/test-user/.env');
      expect(result.stdout).not.toContain('personas/test-user/key.pem');
      const output = fs.readFileSync(outPath, 'utf-8');
      expect(output).toContain('src/ranker.ts');
      expect(output).not.toContain('SYNTHETIC_PRIVATE_RANKER_NOTES');
      expect(output).not.toContain('SYNTHETIC_CLIENT_CONTRACT');
      expect(output).not.toContain('SYNTHETIC_INTERNAL_ROADMAP');
      expect(output).not.toContain('SYNTHETIC_HIDDEN_FILE');
      expect(output).not.toContain('GITIGNORED_ONLY');

      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
      expect(manifest.metrics.candidateFilesScanned).toBe(manifest.files.length);
      expect(manifest.metrics.includedFilesCount).toBe(manifest.files.length);
      expect(manifest.selection).toBeUndefined();

      fs.unlinkSync(rcPath);
      fs.unlinkSync(outPath);
      fs.unlinkSync(manifestPath);
    });
  });

  describe('Packet-Scoped Security Summary (--task vs non-task)', () => {
    it('scopes manifest.security and CLI redaction summary to selected files in --task mode and includes sorted all-file redactions otherwise', () => {
      const secDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-e2e-sec-'));
      fs.mkdirSync(path.join(secDir, 'src'), { recursive: true });

      const syntheticAwsKey = 'AKIA' + '1234567890ABCDEF';
      const syntheticGhToken = 'ghp_' + '0123456789abcdefghijklmnopqrstuvwxyz';

      fs.writeFileSync(
        path.join(secDir, 'src/billing_engine.ts'),
        `export function calculateBillingTotal() { const key = "${syntheticAwsKey}"; return key.length; }\n`
      );
      fs.writeFileSync(
        path.join(secDir, 'src/unrelated_auth.ts'),
        `export function unrelatedAuthHelper() { const tok = "${syntheticGhToken}"; return tok.length; }\n`
      );

      const taskOut = path.join(secDir, 'task-out.md');
      const taskManifest = path.join(secDir, 'task-manifest.json');
      const fullOut = path.join(secDir, 'full-out.md');
      const fullManifest = path.join(secDir, 'full-manifest.json');

      try {
        // 1. --task mode: only src/billing_engine.ts is selected
        const taskRes = spawnSync(process.execPath, [
          cliPath,
          secDir,
          '--task', 'Fix calculateBillingTotal in billing_engine',
          '-o', taskOut,
          '--manifest', taskManifest,
        ], { encoding: 'utf-8' });

        expect(taskRes.status).toBe(0);
        expect(taskRes.stdout).toContain('1 secrets redacted from 1 file(s)');
        expect(taskRes.stdout).not.toContain('2 secrets redacted');

        const parsedTaskManifest = JSON.parse(fs.readFileSync(taskManifest, 'utf-8'));
        expect(parsedTaskManifest.files.map((f: any) => f.path)).toEqual(['src/billing_engine.ts']);
        expect(parsedTaskManifest.security.redactionCount).toBe(1);
        expect(parsedTaskManifest.security.redactedFiles).toEqual(['src/billing_engine.ts']);
        expect(parsedTaskManifest.security.redactionsByRule).toEqual({ 'aws-access-key-id': 1 });

        // 2. --dry-run --task mode: verifies rule-level CLI summary excludes unselected files
        const dryTaskRes = spawnSync(process.execPath, [
          cliPath,
          secDir,
          '--task', 'Fix calculateBillingTotal in billing_engine',
          '--dry-run',
        ], { encoding: 'utf-8' });
        expect(dryTaskRes.status).toBe(0);
        expect(dryTaskRes.stdout).toContain('1 secret(s) safely redacted across 1 file(s).');
        expect(dryTaskRes.stdout).toContain('aws-access-key-id');
        expect(dryTaskRes.stdout).not.toContain('github-token');

        // 3. Non---task mode: both files included, redactedFiles sorted deterministically
        const fullRes = spawnSync(process.execPath, [
          cliPath,
          secDir,
          '-o', fullOut,
          '--manifest', fullManifest,
        ], { encoding: 'utf-8' });

        expect(fullRes.status).toBe(0);
        expect(fullRes.stdout).toContain('2 secrets redacted from 2 file(s)');
        const parsedFullManifest = JSON.parse(fs.readFileSync(fullManifest, 'utf-8'));
        expect(parsedFullManifest.security.redactionCount).toBe(2);
        expect(parsedFullManifest.security.redactedFiles).toEqual([
          'src/billing_engine.ts',
          'src/unrelated_auth.ts',
        ]);
        expect(parsedFullManifest.security.redactionsByRule).toEqual({
          'aws-access-key-id': 1,
          'github-token': 1,
        });
      } finally {
        fs.rmSync(secDir, { recursive: true, force: true });
      }
    });
  });

  describe('CLI vs .codewinnowrc Ignore Precedence', () => {
    it('gives CLI --ignore highest precedence over .codewinnowrc while preserving .gitignore and mandatory sensitive-file rules', () => {
      const precDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codewinnow-e2e-prec-'));
      fs.mkdirSync(path.join(precDir, 'generated'), { recursive: true });
      fs.mkdirSync(path.join(precDir, 'dir'), { recursive: true });

      fs.writeFileSync(path.join(precDir, 'generated/keep.ts'), 'export const keep = 1;\n');
      fs.writeFileSync(path.join(precDir, 'generated/drop.ts'), 'export const drop = 2;\n');
      fs.writeFileSync(path.join(precDir, 'dir/.gitignore'), 'gitignored.txt\n');
      fs.writeFileSync(path.join(precDir, 'dir/gitignored.txt'), 'GITIGNORED\n');
      fs.writeFileSync(path.join(precDir, '.env'), 'SECRET=1\n');
      fs.writeFileSync(path.join(precDir, '.codewinnowrc'), JSON.stringify({
        ignore: ['generated/*', '!generated/drop.ts'],
      }));

      const out1 = path.join(precDir, 'out1.md');
      const out2 = path.join(precDir, 'out2.md');

      try {
        // 1. CLI !generated/keep.ts overrides config generated/*; CLI generated/drop.ts overrides config !generated/drop.ts;
        //    CLI !dir/gitignored.txt does NOT override dir/.gitignore; CLI !.env does NOT bypass mandatory .env exclusion.
        const res1 = spawnSync(process.execPath, [
          cliPath,
          precDir,
          '--ignore', '!generated/keep.ts,generated/drop.ts,!dir/gitignored.txt,!.env',
          '-o', out1,
        ], { encoding: 'utf-8' });

        expect(res1.status).toBe(0);
        const content1 = fs.readFileSync(out1, 'utf-8');
        expect(content1).toContain('--- FILE: generated/keep.ts ---');
        expect(content1).not.toContain('--- FILE: generated/drop.ts ---');
        expect(content1).not.toContain('--- FILE: dir/gitignored.txt ---');
        expect(content1).not.toContain('SECRET=1');

        // 2. --no-gitignore disables dir/.gitignore while preserving custom rules and mandatory .env exclusion
        const res2 = spawnSync(process.execPath, [
          cliPath,
          precDir,
          '--no-gitignore',
          '--ignore', '!generated/keep.ts,generated/drop.ts,!.env',
          '-o', out2,
        ], { encoding: 'utf-8' });

        expect(res2.status).toBe(0);
        const content2 = fs.readFileSync(out2, 'utf-8');
        expect(content2).toContain('--- FILE: generated/keep.ts ---');
        expect(content2).toContain('--- FILE: dir/gitignored.txt ---');
        expect(content2).not.toContain('--- FILE: generated/drop.ts ---');
        expect(content2).not.toContain('SECRET=1');
      } finally {
        fs.rmSync(precDir, { recursive: true, force: true });
      }
    });
  });
});

