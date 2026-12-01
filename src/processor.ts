import * as crypto from 'crypto';
import { FileInfo, DryRunResult, ProcessResult, OutputFormat, SecuritySummary, ManifestSelectionMetadata } from './types.js';
import { DEFAULT_MODEL_ID, countTokens, estimateCost, getModelPricing } from './tokenizer.js';

/**
 * Escape XML special characters in attributes/text nodes
 */
export function escapeXmlText(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Wrap content safely inside CDATA sections, splitting any occurrences of ']]>'
 * so that conforming XML parsers never confuse code content with document structure.
 */
export function escapeCdata(content: string): string {
  return '<![CDATA[' + content.replace(/\]\]>/g, ']]]]><![CDATA[>') + ']]>';
}

/**
 * Format a single file as markdown
 */
export function formatFile(file: FileInfo): string {
  return `--- FILE: ${file.path} ---\n${file.content}\n--- END FILE ---`;
}

/**
 * Generate the full markdown output from files
 */
export function generateMarkdown(files: FileInfo[]): string {
  const parts = files.map(formatFile);
  return parts.join('\n\n');
}

/**
 * Format a single file as an XML document (Anthropic Claude prompt standard)
 */
export function formatFileXml(file: FileInfo, index: number): string {
  const escapedPath = escapeXmlText(file.path);
  return `<document index="${index + 1}">\n<source>${escapedPath}</source>\n<document_content>\n${escapeCdata(file.content)}\n</document_content>\n</document>`;
}

/**
 * Generate the full XML output from files (optimized for Claude prompts)
 */
export function generateXml(files: FileInfo[]): string {
  const parts = files.map((file, idx) => formatFileXml(file, idx));
  return `<documents>\n${parts.join('\n')}\n</documents>`;
}

/**
 * Generate output according to chosen format ('markdown' | 'xml')
 */
export function generateOutput(files: FileInfo[], format: OutputFormat = 'markdown'): string {
  if (format === 'xml') {
    return generateXml(files);
  }
  return generateMarkdown(files);
}

/**
 * Calculate tokens for the full output string under cl100k_base
 */
export function calculateTokens(output: string): number {
  return countTokens(output);
}

/**
 * Calculate per-file token estimates and SHA-256 hashes
 */
export function enrichFileInfos(files: FileInfo[]): FileInfo[] {
  return files.map(file => {
    const tokens = file.tokens > 0 ? file.tokens : countTokens(file.content);
    const bytes = file.bytes > 0 ? file.bytes : Buffer.byteLength(file.content, 'utf-8');
    const sha256 = file.sha256 || crypto.createHash('sha256').update(file.content).digest('hex');
    return {
      ...file,
      tokens,
      bytes,
      sha256,
    };
  });
}

/**
 * Aggregate security summary across files
 */
function buildSecuritySummary(files: FileInfo[]): SecuritySummary {
  const redactedFiles: string[] = [];
  const redactionsByRule: Record<string, number> = {};
  let totalRedactions = 0;

  for (const file of files) {
    if (file.redacted) {
      redactedFiles.push(file.path);
    }
  }

  return {
    totalRedactions,
    redactionsByRule,
    redactedFiles,
  };
}

/**
 * Process files for dry run
 */
export function processDryRun(
  files: FileInfo[], 
  format: OutputFormat = 'markdown', 
  model: string = DEFAULT_MODEL_ID,
  maxOutputTokens?: number,
  security?: SecuritySummary,
  selection?: ManifestSelectionMetadata
): DryRunResult {
  const enrichedFiles = enrichFileInfos(files);
  const output = generateOutput(enrichedFiles, format);
  const totalTokens = calculateTokens(output);
  const estimatedCost = estimateCost(totalTokens, model);
  const pricing = getModelPricing(model);
  
  const aggregateInputBytes = enrichedFiles.reduce((acc, f) => acc + f.bytes, 0);
  const outputBytes = Buffer.byteLength(output, 'utf-8');
  const budgetSatisfied = maxOutputTokens ? totalTokens <= maxOutputTokens : true;

  const secSummary = security || buildSecuritySummary(enrichedFiles);

  return {
    files: enrichedFiles,
    totalTokens,
    estimatedCost,
    modelId: pricing ? pricing.id : model,
    modelName: pricing ? pricing.name : model,
    isProxy: pricing ? pricing.isProxy : true,
    pricingAvailable: pricing !== null,
    format,
    aggregateInputBytes,
    outputBytes,
    budgetSatisfied,
    maxOutputTokens,
    security: secSummary,
    selection,
  };
}

/**
 * Process files for full output
 */
export function processFull(
  files: FileInfo[], 
  format: OutputFormat = 'markdown', 
  model: string = DEFAULT_MODEL_ID,
  maxOutputTokens?: number,
  security?: SecuritySummary,
  selection?: ManifestSelectionMetadata
): ProcessResult {
  const enrichedFiles = enrichFileInfos(files);
  const output = generateOutput(enrichedFiles, format);
  const totalTokens = calculateTokens(output);
  const estimatedCost = estimateCost(totalTokens, model);
  const pricing = getModelPricing(model);

  const aggregateInputBytes = enrichedFiles.reduce((acc, f) => acc + f.bytes, 0);
  const outputBytes = Buffer.byteLength(output, 'utf-8');
  const budgetSatisfied = maxOutputTokens ? totalTokens <= maxOutputTokens : true;

  const secSummary = security || buildSecuritySummary(enrichedFiles);

  return {
    output,
    markdown: output, // Alias for backward compatibility
    totalTokens,
    estimatedCost,
    format,
    modelId: pricing ? pricing.id : model,
    modelName: pricing ? pricing.name : model,
    isProxy: pricing ? pricing.isProxy : true,
    pricingAvailable: pricing !== null,
    aggregateInputBytes,
    outputBytes,
    budgetSatisfied,
    maxOutputTokens,
    security: secSummary,
    files: enrichedFiles,
    selection,
  };
}