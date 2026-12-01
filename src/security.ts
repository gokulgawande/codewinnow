import * as path from 'path';

/**
 * Result of content-level secret scanning and redaction.
 */
export interface ContentRedactionResult {
  content: string;
  redacted: boolean;
  totalRedactions: number;
  redactionsByRule: Record<string, number>;
}

/**
 * High-confidence secret detection rules.
 * Each rule targets a well-known, distinct token structure or key format.
 */
interface SecretRule {
  id: string;
  name: string;
  regex: RegExp;
}

const SECRET_RULES: SecretRule[] = [
  {
    id: 'private-key',
    name: 'Private Key Block',
    regex: /-----BEGIN (?:[A-Z0-9_-]+ )?PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END (?:[A-Z0-9_-]+ )?PRIVATE KEY(?: BLOCK)?-----/g,
  },
  {
    id: 'aws-access-key-id',
    name: 'AWS Access Key ID',
    regex: /\b(AKIA|ABIA|ACCA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    id: 'github-token',
    name: 'GitHub Personal Access / OAuth / Fine-Grained Token',
    regex: /\b(?:gh[pousr]_[A-Za-z0-9_]{36,255}|github_pat_[A-Za-z0-9_]{82})\b/g,
  },
  {
    id: 'slack-token',
    name: 'Slack Access Token',
    regex: /\bxox[baprs]-[0-9]{10,13}-[0-9]{10,13}[a-zA-Z0-9-]*\b/g,
  },
  {
    id: 'google-api-key',
    name: 'Google API Key',
    regex: /\bAIza[0-9A-Za-z\-_]{35}\b/g,
  },
  {
    id: 'openai-api-key',
    name: 'OpenAI API Secret Key',
    regex: /\bsk-(?:proj-)?[a-zA-Z0-9_-]{32,}\b/g,
  },
  {
    id: 'anthropic-api-key',
    name: 'Anthropic API Key',
    regex: /\bsk-ant-[a-zA-Z0-9_-]{32,}\b/g,
  },
];

/**
 * Exact or wildcard filename patterns to identify sensitive files.
 * Checked against path.basename(filePath).
 */
const SENSITIVE_FILENAME_PATTERNS = [
  // Environment files (.env, .env.*, *.env, *.env.*)
  /(?:^|\.)env(?:\..+)?$/i,
  // Key & certificate files
  /\.(?:pem|key|p12|pfx|pkcs8|pkcs12|p8|crt|cer|der|p7b|p7c|ppk|ovpn|kdbx|jks|keystore)$/i,
  // SSH private keys
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\..+)?$/i,
  // Kubernetes configs
  /(?:^|\.)kubeconfig$/i,
  /^kubeconfig$/i,
  // Package manager / auth / history files
  /^\.?(?:netrc|htpasswd|bash_history|zsh_history|pypirc)$/i,
  /^pip\.conf$/i,
  /^\.npmrc$/i,
  /^\.yarnrc(?:\.yml)?$/i,
  // Cloud service account JSON credentials
  /^(?:service-account.*|client_secret.*|credentials|azure)\.json$/i,
];

/**
 * Path substring patterns that identify sensitive files regardless of directory nesting.
 * (e.g. project/.aws/credentials, sub/.docker/config.json).
 */
const SENSITIVE_PATH_SUFFIXES = [
  '.aws/credentials',
  '.aws/config',
  '.docker/config.json',
  'docker/config.json',
  '.kube/config',
  'kube/config',
  '.gem/credentials',
  '.cargo/credentials',
  'gcloud/credentials.db',
  'gcloud/access_tokens.db',
];

/**
 * Check if a file path matches sensitive credential file patterns.
 * Handles root and nested paths reliably.
 */
export function isSensitivePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/');
  const baseName = path.basename(normalized);

  // Check filename patterns
  for (const pattern of SENSITIVE_FILENAME_PATTERNS) {
    if (pattern.test(baseName)) {
      return true;
    }
  }

  // Check path suffixes (handles nested directories like dir/.aws/credentials)
  for (const suffix of SENSITIVE_PATH_SUFFIXES) {
    if (normalized === suffix || normalized.endsWith('/' + suffix)) {
      return true;
    }
  }

  return false;
}

/**
 * Scans content for recognizable high-confidence secrets and replaces them
 * with safe in-memory redaction markers: [REDACTED SECRET: <rule-id>]
 * 
 * Crucially:
 * - Does NOT alter files on disk.
 * - Does NOT return or record the raw secret values.
 * - Preserves surrounding non-sensitive source context.
 */
export function scanAndRedactContent(content: string): ContentRedactionResult {
  let redactedContent = content;
  let totalRedactions = 0;
  const redactionsByRule: Record<string, number> = {};

  for (const rule of SECRET_RULES) {
    // Reset regex state
    rule.regex.lastIndex = 0;
    let matchCount = 0;

    redactedContent = redactedContent.replace(rule.regex, () => {
      matchCount++;
      return `[REDACTED SECRET: ${rule.id}]`;
    });

    if (matchCount > 0) {
      redactionsByRule[rule.id] = (redactionsByRule[rule.id] || 0) + matchCount;
      totalRedactions += matchCount;
    }
  }

  return {
    content: redactedContent,
    redacted: totalRedactions > 0,
    totalRedactions,
    redactionsByRule,
  };
}
