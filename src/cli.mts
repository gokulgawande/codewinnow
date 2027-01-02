#!/usr/bin/env node
import { Command } from 'commander';
import * as path from 'path';
import * as fs from 'fs';
import { fileURLToPath } from 'url';
import chalk from 'chalk';
import ora from 'ora';
import { CliOptions, DryRunResult, IgnoreRuleInput, ManifestSelectionMetadata, OutputFormat, SecuritySummary, SkippedFile } from './types.js';
import { AggregateSizeExceededError, IgnoreAuditCollector, getFiles, readFiles } from './file-utils.js';
import { processDryRun, processFull } from './processor.js';
import { DEFAULT_MODEL_ID, ModelPricing, freeEncoder, getEffectiveInputCostPerMillion, getModelPricing, validateModelName, TOKENIZER_ENCODING } from './tokenizer.js';
import { loadConfigFile } from './config.js';
import { copyToClipboard } from './clipboard.js';
import { buildManifest, TOOL_VERSION } from './manifest.js';
import { selectTaskFiles } from './selector.js';

function configureProgram(program: Command): void {
  program
    .name('codewinnow')
    .description('Deterministic, token-aware context selection and codebase packing CLI for AI coding agents')
    .version(TOOL_VERSION)
    .argument('[path]', 'Directory to crawl (defaults to current directory)', '.')
    .option('-o, --output <filename>', 'Save output to a file instead of stdout')
    .option('-i, --ignore <patterns>', 'Comma-separated glob patterns to ignore')
    .option('-f, --format <format>', 'Output format: markdown or xml (default: markdown)', (value) => {
      const normalized = value.toLowerCase().trim();
      if (normalized !== 'markdown' && normalized !== 'xml') {
        throw new Error("Invalid --format: must be 'markdown' or 'xml'");
      }
      return normalized as OutputFormat;
    })
    .option('-m, --model <name>', `Model for input cost estimation (gpt-6.2-sol, claude-sonnet-5-5, deepseek-flash; default: ${DEFAULT_MODEL_ID})`, (value) => {
      return validateModelName(value);
    })
    .option('-c, --copy', 'Copy the generated context directly to the system clipboard')
    .option('--manifest <filename>', 'Write a machine-readable JSON manifest report')
    .option('--no-gitignore', 'Do not respect .gitignore files (security exclusions remain active)')
    .option('--dry-run', 'Output summary without generating full output')
    .option('--max-file-size <mb>', 'Maximum individual file size in MB to process (default: 10)', (value) => {
      const parsed = parseInt(value, 10);
      if (isNaN(parsed) || parsed <= 0) {
        throw new Error('Invalid --max-file-size: must be a positive integer');
      }
      return parsed;
    })
    .option('--max-total-size <mb>', 'Maximum aggregate input size in MB across all files (default: 50)', (value) => {
      const parsed = parseInt(value, 10);
      if (isNaN(parsed) || parsed <= 0) {
        throw new Error('Invalid --max-total-size: must be a positive integer');
      }
      return parsed;
    })
    .option('--max-output-tokens <count>', 'Hard upper limit for output context tokens', (value) => {
      const parsed = parseInt(value, 10);
      if (isNaN(parsed) || parsed <= 0) {
        throw new Error('Invalid --max-output-tokens: must be a positive integer');
      }
      return parsed;
    })
    .option('-t, --task <description>', '[Experimental] Select context files relevant to an engineering task description')
    .option('--explain-selection', 'Display file selection scores and reasons on stderr (requires --task)')
    .helpOption('-h, --help', 'Display help for command');
}

async function main(options: CliOptions, targetPath: string, absolutePath: string): Promise<void> {
  // Validate path exists
  if (!fs.existsSync(absolutePath)) {
    console.error(chalk.red(`Error: Path "${absolutePath}" does not exist`));
    process.exit(1);
  }

  if (!fs.statSync(absolutePath).isDirectory()) {
    console.error(chalk.red(`Error: "${absolutePath}" is not a directory`));
    process.exit(1);
  }

  // Load config file (.codewinnowrc, .codewinnow.json, or legacy .ctxforgerc) if present
  let configFile = null;
  try {
    configFile = loadConfigFile(absolutePath);
  } catch (error) {
    console.error(chalk.red(`Configuration error: ${error instanceof Error ? error.message : String(error)}`));
    process.exit(1);
  }

  // Combine custom ignore patterns: config file first, CLI flags last so CLI takes highest precedence
  const cliIgnorePatterns = options.ignore
    ? options.ignore.split(',').map(p => p.trim()).filter(p => p.length > 0)
    : [];
  const configIgnorePatterns = configFile?.ignore || [];
  const customIgnorePatterns = [...configIgnorePatterns, ...cliIgnorePatterns];
  const ignoreRuleInputs: IgnoreRuleInput[] = [
    ...configIgnorePatterns.map(pattern => ({ source: 'config' as const, pattern })),
    ...cliIgnorePatterns.map(pattern => ({ source: 'cli' as const, pattern })),
  ];
  const ignoreAuditCollector: IgnoreAuditCollector = { ruleInputs: ignoreRuleInputs };

  // Resolve active output format (CLI flag > config file > 'markdown')
  const format: OutputFormat = options.format || configFile?.format || 'markdown';

  // Resolve active model (CLI flag > config file > DEFAULT_MODEL_ID)
  const rawModel = options.model || configFile?.model || DEFAULT_MODEL_ID;
  let model: string;
  try {
    model = validateModelName(rawModel);
  } catch (error) {
    console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
    process.exit(1);
  }
  const pricing = getModelPricing(model);

  // Convert sizes (CLI flag > config file > default)
  const maxFileSizeMb = options.maxFileSize || configFile?.maxFileSize || 10;
  const maxFileSizeBytes = maxFileSizeMb * 1024 * 1024;

  const maxTotalSizeMb = options.maxTotalSize || configFile?.maxTotalSize || 50;
  const maxTotalSizeBytes = maxTotalSizeMb * 1024 * 1024;

  const maxOutputTokens = options.maxOutputTokens || configFile?.maxOutputTokens || undefined;
  const manifestPath = options.manifest || configFile?.manifest || undefined;

  // Validate --explain-selection and --task
  const rawTask = options.task;
  const explainSelection = Boolean(options.explainSelection);

  if (rawTask !== undefined && rawTask.trim().length === 0) {
    console.error(chalk.red('Error: Task description cannot be empty or whitespace'));
    process.exit(1);
  }

  if (explainSelection && (!rawTask || rawTask.trim().length === 0)) {
    console.error(chalk.red('Error: --explain-selection requires --task to be specified'));
    process.exit(1);
  }

  const taskDescription = rawTask && rawTask.trim().length > 0 ? rawTask.trim() : undefined;

  // Resolve output and manifest file paths for exclusion from scanner
  const outputFilePath = options.output ? path.resolve(options.output) : undefined;
  const manifestFilePath = manifestPath ? path.resolve(manifestPath) : undefined;

  // Track skipped files
  const skippedFiles: SkippedFile[] = [];

  const isStdoutContext = !options.output && !options.dryRun;
  const spinner = isStdoutContext ? null : ora('Scanning files...').start();

  try {
    // Scan and validate files with hierarchical ignore and security checks
    const validatedFiles = await getFiles(
      absolutePath,
      customIgnorePatterns,
      options.gitignore !== false && !options.noGitignore,
      maxFileSizeBytes,
      skippedFiles,
      outputFilePath,
      manifestFilePath,
      maxTotalSizeBytes,
      undefined,
      ignoreAuditCollector
    );

    if (validatedFiles.length === 0) {
      if (spinner) spinner.stop();
      console.error(chalk.yellow('No files found to process.'));
      printSkippedSummary(skippedFiles, true);
      return;
    }

    let filesToProcess = validatedFiles;
    let selectionMetadata: ManifestSelectionMetadata | undefined = undefined;

    if (taskDescription) {
      if (spinner) {
        spinner.text = 'Selecting task-relevant context files...';
      }
      try {
        const selectionResult = selectTaskFiles(validatedFiles, taskDescription, {
          maxOutputTokens,
          format,
          explain: explainSelection,
        });

        filesToProcess = selectionResult.selectedFiles;
        selectionMetadata = selectionResult.metadata;

        if (explainSelection && selectionResult.explanationText) {
          process.stderr.write(selectionResult.explanationText + '\n');
        }

        if (filesToProcess.length === 0) {
          if (spinner) spinner.stop();
          if (selectionMetadata?.tokenBudget && !selectionMetadata.tokenBudget.budgetSatisfied) {
            console.error(chalk.red(`Error: Task-aware selection exceeded token budget: no relevant files could fit within the specified limit of ${maxOutputTokens} tokens`));
            process.exit(1);
          }
          console.error(chalk.red('Error: Task-aware selection found no relevant files for the specified task'));
          process.exit(1);
        }
      } catch (error) {
        if (spinner) spinner.stop();
        console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
        process.exit(1);
      }
    }

    if (spinner) {
      spinner.text = `Processing ${filesToProcess.length} files...`;
    }

    // Convert in-memory validated files to FileInfo array
    const fileInfos = await readFiles(absolutePath, filesToProcess, skippedFiles);

    // Derive manifest/CLI security summary unconditionally from the emitted context packet
    const packetSecuritySummary: SecuritySummary = filesToProcess.reduce<SecuritySummary>(
      (acc, f) => {
        if (f.redacted) {
          acc.redactedFiles.push(f.relativePath);
          for (const [ruleId, count] of Object.entries(f.redactionsByRule ?? {})) {
            acc.redactionsByRule[ruleId] = (acc.redactionsByRule[ruleId] || 0) + count;
            acc.totalRedactions += count;
          }
        }
        return acc;
      },
      { totalRedactions: 0, redactionsByRule: {}, redactedFiles: [] }
    );
    packetSecuritySummary.redactedFiles.sort((a, b) => a.localeCompare(b));

    if (options.dryRun) {
      if (spinner) spinner.stop();
      const result: DryRunResult = processDryRun(fileInfos, format, model, maxOutputTokens, packetSecuritySummary, selectionMetadata);
      printDryRunResult(result, maxFileSizeMb, maxTotalSizeMb);

      if (manifestFilePath) {
        const manifest = buildManifest({
          result,
          targetDir: targetPath,
          skippedFiles,
          maxFileSizeMb,
          maxTotalSizeMb,
          candidateFilesCount: validatedFiles.length,
          ignoreAudit: ignoreAuditCollector.report,
        });
        fs.writeFileSync(manifestFilePath, JSON.stringify(manifest, null, 2) + '\n', 'utf-8');
        console.log(chalk.green(`✓ Manifest written to ${manifestPath}`));
      }

      printSkippedSummary(skippedFiles, false);
      return;
    }

    // Full Context Generation Mode
    if (spinner) {
      spinner.text = `Generating ${format.toUpperCase()} context...`;
    }

    const result = processFull(fileInfos, format, model, maxOutputTokens, packetSecuritySummary, selectionMetadata);
    if (spinner) spinner.stop();

    // Enforce hard output-token budget guard
    if (maxOutputTokens && !result.budgetSatisfied) {
      console.error(chalk.red(`\n❌ Error: Output context exceeds token budget!`));
      console.error(chalk.red(`  Generated tokens: ${result.totalTokens.toLocaleString()}`));
      console.error(chalk.red(`  Configured limit: ${maxOutputTokens.toLocaleString()}`));
      console.error(chalk.gray(`  (Budget exceeded by ${(result.totalTokens - maxOutputTokens).toLocaleString()} tokens)`));
      console.error(chalk.yellow(`No output file was written and clipboard copy was prevented.`));
      process.exit(1);
    }

    if (options.output) {
      fs.writeFileSync(options.output, result.output, 'utf-8');
      console.log(chalk.green(`✓ Output written to ${options.output}`));
      console.log(chalk.gray(`  Format:       ${format.toUpperCase()}`));
      console.log(chalk.gray(`  Tokens:       ${result.totalTokens.toLocaleString()} (${TOKENIZER_ENCODING})`));
      if (pricing) {
        const costStr = result.estimatedCost !== null ? `$${result.estimatedCost.toFixed(4)}` : 'N/A';
        const proxyNotice = pricing.isProxy ? ` (proxy input-only estimate for ${pricing.name})` : ' (input-only estimate)';
        const { effectiveRate, qualifier } = formatPricingRateDetails(pricing, result.totalTokens);
        console.log(chalk.gray(`  Est. cost:    ${costStr}${proxyNotice}`));
        console.log(chalk.gray(`  Pricing rate: $${effectiveRate}/1M input tokens${qualifier} (${pricing.provider}, verified ${pricing.pricingVerifiedDate})`));
      }
      if (result.security.totalRedactions > 0) {
        console.log(chalk.yellow(`  Security:     ${result.security.totalRedactions} secrets redacted from ${result.security.redactedFiles.length} file(s)`));
      }
      printSkippedSummary(skippedFiles, false);
    } else {
      // PURE STDOUT MODE: Only the generated artifact is sent to stdout
      process.stdout.write(result.output + '\n');

      // Diagnostics, token info, and skipped summary sent to stderr
      console.error(chalk.gray(`\nℹ️  Context generated: ${result.totalTokens.toLocaleString()} tokens (${TOKENIZER_ENCODING}).`));
      if (pricing) {
        const costStr = result.estimatedCost !== null ? `$${result.estimatedCost.toFixed(4)}` : 'N/A';
        const { effectiveRate, qualifier } = formatPricingRateDetails(pricing, result.totalTokens);
        const proxyTag = pricing.isProxy ? 'proxy ' : '';
        console.error(chalk.gray(`    Estimated ${proxyTag}input cost: ${costStr} (${pricing.name} @ $${effectiveRate}/1M input tokens${qualifier}, verified ${pricing.pricingVerifiedDate}).`));
      }
      if (result.security.totalRedactions > 0) {
        console.error(chalk.yellow(`    Security: ${result.security.totalRedactions} secrets redacted from ${result.security.redactedFiles.length} file(s).`));
      }
      printSkippedSummary(skippedFiles, true);
    }

    // Write manifest if requested
    if (manifestFilePath) {
      const manifest = buildManifest({
        result,
        targetDir: targetPath,
        skippedFiles,
        maxFileSizeMb,
        maxTotalSizeMb,
        rawOutput: result.output,
        candidateFilesCount: validatedFiles.length,
        ignoreAudit: ignoreAuditCollector.report,
      });
      fs.writeFileSync(manifestFilePath, JSON.stringify(manifest, null, 2) + '\n', 'utf-8');
      if (options.output) {
        console.log(chalk.green(`✓ Manifest written to ${manifestPath}`));
      } else {
        console.error(chalk.green(`✓ Manifest written to ${manifestPath}`));
      }
    }

    // Copy to clipboard if requested
    if (options.copy) {
      const copied = copyToClipboard(result.output);
      if (copied) {
        console.error(chalk.green('✓ Copied generated context to clipboard!'));
      } else {
        console.error(chalk.yellow('⚠️ Could not copy to clipboard (no supported system clipboard tool found).'));
      }
    }
  } catch (error) {
    if (spinner) spinner.stop();
    if (error instanceof AggregateSizeExceededError) {
      console.error(chalk.red(`\n❌ ${error.message}`));
    } else {
      console.error(chalk.red('\nError:'), error instanceof Error ? error.message : String(error));
    }
    process.exit(1);
  } finally {
    freeEncoder();
  }
}

function formatPricingRateDetails(pricing: ModelPricing, totalTokens: number): { effectiveRate: number; qualifier: string } {
  const effectiveRate = getEffectiveInputCostPerMillion(totalTokens, pricing.id) ?? pricing.costPerMillion;
  const qualifiers: string[] = [];
  if (
    pricing.longContextThreshold !== undefined &&
    pricing.longContextCostPerMillion !== undefined &&
    totalTokens > pricing.longContextThreshold
  ) {
    qualifiers.push(`approx. long-context >${Math.round(pricing.longContextThreshold / 1000)}K proxy tokens`);
  }
  if (pricing.rateLabel) {
    qualifiers.push(pricing.rateLabel);
  }
  const qualifier = qualifiers.length > 0 ? `, ${qualifiers.join(', ')}` : '';
  return { effectiveRate, qualifier };
}

function printDryRunResult(result: DryRunResult, maxFileSizeMb: number, maxTotalSizeMb: number): void {
  const pricing = getModelPricing(result.modelId);
  console.log(chalk.bold(`\n📊 Dry Run Summary (${result.format.toUpperCase()} format)\n`));

  console.log(chalk.cyan('Files to be included (per-file estimates under cl100k_base):'));
  for (const file of result.files) {
    const sizeStr = `${(file.bytes / 1024).toFixed(1)} KB`.padStart(9);
    const redactionTag = file.redacted ? chalk.yellow(' [REDACTED]') : '';
    console.log(`  ${chalk.gray(file.path.padEnd(52))} ${chalk.blue(sizeStr)}  ${chalk.yellow(file.tokens.toLocaleString().padStart(7))} tokens${redactionTag}`);
  }

  console.log(chalk.bold('\nTotals & Accounting:'));
  console.log(`  ${chalk.gray('Files included:'.padEnd(52))} ${chalk.white(result.files.length.toString())}`);
  console.log(`  ${chalk.gray('Per-file size limit:'.padEnd(52))} ${chalk.white(maxFileSizeMb + ' MB')}`);
  console.log(`  ${chalk.gray('Aggregate input size:'.padEnd(52))} ${chalk.white((result.aggregateInputBytes / 1024).toFixed(1) + ' KB (limit: ' + maxTotalSizeMb + ' MB)')}`);
  console.log(`  ${chalk.gray('Output format:'.padEnd(52))} ${chalk.cyan(result.format.toUpperCase())}`);
  console.log(`  ${chalk.gray('Output size:'.padEnd(52))} ${chalk.white((result.outputBytes / 1024).toFixed(1) + ' KB')}`);
  console.log(`  ${chalk.gray(`Total tokens (${TOKENIZER_ENCODING}):`.padEnd(52))} ${chalk.yellow(result.totalTokens.toLocaleString())}`);

  if (result.maxOutputTokens) {
    const budgetStatus = result.budgetSatisfied
      ? chalk.green(`✓ PASS (${result.totalTokens.toLocaleString()} / ${result.maxOutputTokens.toLocaleString()})`)
      : chalk.red(`❌ EXCEEDED by ${(result.totalTokens - result.maxOutputTokens).toLocaleString()} tokens`);
    console.log(`  ${chalk.gray('Token budget check:'.padEnd(52))} ${budgetStatus}`);
  }

  if (pricing) {
    const costStr = result.estimatedCost !== null ? `$${result.estimatedCost.toFixed(4)}` : 'N/A';
    const proxyLabel = pricing.isProxy ? ` (proxy for ${pricing.name})` : '';
    const { effectiveRate, qualifier } = formatPricingRateDetails(pricing, result.totalTokens);
    console.log(`  ${chalk.gray(`Estimated input cost${proxyLabel}:`.padEnd(52))} ${chalk.green(costStr)}`);
    console.log(`  ${chalk.gray('Pricing rate:'.padEnd(52))} ${chalk.gray(`$${effectiveRate}/1M input tokens${qualifier} (${pricing.provider}, verified ${pricing.pricingVerifiedDate})`)}`);
  }

  if (result.security.totalRedactions > 0) {
    console.log(chalk.bold('\n🛡️  Content Redactions:'));
    console.log(`  ${chalk.yellow(result.security.totalRedactions.toString())} secret(s) safely redacted across ${chalk.yellow(result.security.redactedFiles.length.toString())} file(s).`);
    for (const [ruleId, count] of Object.entries(result.security.redactionsByRule)) {
      console.log(`  - Rule [${ruleId}]: ${count} match(es) replaced with [REDACTED SECRET: ${ruleId}]`);
    }
  }

  console.log(chalk.gray(`\nℹ️  Token counts are computed under ${TOKENIZER_ENCODING} for the exported context packet only.`));
  console.log(chalk.gray(`    Cost estimates are approximate proxies for context input only (excluding system prompts, chat history, output tokens, and caching); actual provider billing tiers and long-context thresholds may differ.`));
  console.log(chalk.gray('\nRun without --dry-run to generate the full output.'));
}

function printSkippedSummary(skippedFiles: SkippedFile[], useStderr: boolean = false): void {
  if (skippedFiles.length === 0) return;

  const log = useStderr ? console.error : console.log;
  log(chalk.bold('\n⚠️  Skipped Files:'));

  // Group by reason
  const byReason = skippedFiles.reduce((acc, file) => {
    if (!acc[file.reason]) acc[file.reason] = [];
    acc[file.reason].push(file.path);
    return acc;
  }, {} as Record<string, string[]>);

  const reasonLabels: Record<string, string> = {
    'symlink-outside-root': 'Symlink pointing outside root directory',
    'permission-denied': 'Permission denied',
    'file-too-large': 'File exceeds per-file size limit',
    'aggregate-size-exceeded': 'Aggregate file size exceeds total limit',
    'not-found': 'File not found or deleted during scan',
    'utf8-decode-error': 'Invalid UTF-8 encoding (not safely decodable)',
    'binary-content': 'Binary content detected',
    'sensitive-file': 'Mandatory sensitive file protection (excluded by default)',
    'output-file-excluded': 'Output destination file excluded from scan',
    'manifest-file-excluded': 'Manifest destination file excluded from scan',
  };

  for (const [reason, files] of Object.entries(byReason)) {
    const label = reasonLabels[reason] || reason;
    log(chalk.yellow(`  ${label} (${files.length}):`));
    for (const file of files.slice(0, 5)) {
      log(chalk.gray(`    ${file}`));
    }
    if (files.length > 5) {
      log(chalk.gray(`    ... and ${files.length - 5} more`));
    }
  }
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false;
  try {
    const invoked = fs.realpathSync(path.resolve(process.argv[1]));
    const current = fs.realpathSync(fileURLToPath(import.meta.url));
    return invoked === current;
  } catch {
    return false;
  }
}

function runCli(argv: string[] = process.argv): void {
  const program = new Command();
  configureProgram(program);
  program.parse(argv);
  const options = program.opts() as CliOptions;
  const targetPath = program.args[0] || '.';
  const absolutePath = path.resolve(targetPath);
  void main(options, targetPath, absolutePath);
}

if (isDirectExecution()) {
  runCli();
}
