import fs from 'node:fs/promises';
import path from 'node:path';
import type { SecretSpec } from '../types/canonical';
import { walkFilesRecursive } from './paths';
import { VAULT_FILE_NAME } from './vault';

export interface SecretFinding {
  filePath: string;
  line: number;
  rule: string;
  preview: string;
}

const KNOWN_SECRET_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: 'github-token', regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { name: 'github-pat', regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { name: 'anthropic-key', regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { name: 'openai-key', regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g },
  { name: 'google-api-key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: 'aws-access-key', regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'slack-token', regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g },
  { name: 'private-key-header', regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g },
  { name: 'bearer-token', regex: /\bBearer\s+(?!\$\{)[A-Za-z0-9._~+/=-]{20,}\b/g },
];

const SENSITIVE_KEY_REGEX =
  /(?:token|secret|api[_-]?key|apikey|password|passwd|authorization|private[_-]?key|access[_-]?key|client[_-]?secret)/i;

const PLACEHOLDER_ONLY_REGEX = /^\s*(?:Bearer\s+)?\$\{(?:secret|env):[A-Za-z_][A-Za-z0-9_]*\}\s*$/i;
const ENV_REF_ONLY_REGEX = /^\s*(?:Bearer\s+)?\$[A-Za-z_][A-Za-z0-9_]*\s*$/;
const DUMMY_VALUE_REGEX =
  /^(?:your[_-]?.*|example.*|placeholder.*|changeme|replace[_-]?me|dummy|test|xxx+|true|false|\*+)$/i;

function shannonEntropy(input: string): number {
  const counts = new Map<string, number>();
  for (const ch of input) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / input.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

export function looksLikeSecretValue(keyName: string, rawValue: string): boolean {
  const value = rawValue.trim();
  if (!value || value.length < 8) return false;
  if (PLACEHOLDER_ONLY_REGEX.test(value) || ENV_REF_ONLY_REGEX.test(value)) return false;
  if (DUMMY_VALUE_REGEX.test(value)) return false;
  if (/^https?:\/\//i.test(value)) return false;

  for (const { regex } of KNOWN_SECRET_PATTERNS) {
    regex.lastIndex = 0;
    if (regex.test(value)) return true;
  }

  if (SENSITIVE_KEY_REGEX.test(keyName)) {
    const tokenPart = value.replace(/^Bearer\s+/i, '').trim();
    if (tokenPart.length >= 12 && shannonEntropy(tokenPart) >= 2.8) {
      return true;
    }
  }

  return false;
}

function redactPreview(matchText: string): string {
  if (matchText.length <= 8) return '***';
  return `${matchText.slice(0, 4)}...${matchText.slice(-3)}`;
}

export function scanTextForSecrets(text: string, filePath: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const lines = text.split(/\r?\n/);

  lines.forEach((lineText, idx) => {
    const lineNum = idx + 1;
    // Skip lines that only contain canonical placeholders
    const strippedLine = lineText.replace(/\$\{(?:secret|env):[A-Za-z_][A-Za-z0-9_]*\}/g, '');

    for (const { name, regex } of KNOWN_SECRET_PATTERNS) {
      regex.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = regex.exec(strippedLine)) !== null) {
        findings.push({
          filePath,
          line: lineNum,
          rule: name,
          preview: redactPreview(m[0]),
        });
      }
    }

    // Heuristic key: value / key = value check (YAML/JSON/TOML/ENV)
    const kvMatch = strippedLine.match(
      /["']?([A-Za-z0-9_.-]+)["']?\s*[:=]\s*["']([^"'\r\n]{12,})["']/,
    );
    if (kvMatch && kvMatch[1] && kvMatch[2]) {
      const keyName = kvMatch[1];
      const val = kvMatch[2];
      const alreadyFound = findings.some((f) => f.line === lineNum);
      if (!alreadyFound && looksLikeSecretValue(keyName, val)) {
        findings.push({
          filePath,
          line: lineNum,
          rule: `sensitive-key(${keyName})`,
          preview: redactPreview(val),
        });
      }
    }
  });

  return findings;
}

export async function scanRepoForSecrets(repoPath: string): Promise<SecretFinding[]> {
  const files = await walkFilesRecursive(repoPath, new Set(['.git', 'node_modules']));
  const findings: SecretFinding[] = [];

  for (const filePath of files) {
    const base = path.basename(filePath);
    if (base === VAULT_FILE_NAME) continue;
    // Skip likely binary extensions
    if (/\.(png|jpg|jpeg|gif|webp|ico|pdf|zip|gz|exe|dll|so|dylib|woff2?)$/i.test(base)) {
      continue;
    }
    const content = await fs.readFile(filePath, 'utf8').catch(() => null);
    if (content === null) continue;
    const rel = path.relative(repoPath, filePath);
    findings.push(...scanTextForSecrets(content, rel));
  }

  return findings;
}

export function suggestSecretKeyName(contextParts: string[]): string {
  const joined = contextParts
    .filter(Boolean)
    .join('_')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/^([0-9])/, 'SECRET_$1');
  return joined || 'HARNESS_SECRET';
}

export interface ScrubResult<T> {
  scrubbed: T;
  extractedSecrets: Record<string, string>;
  secretSpecs: SecretSpec[];
}

export function scrubObjectSecrets<T>(
  input: T,
  prefixParts: string[] = [],
): ScrubResult<T> {
  const extractedSecrets: Record<string, string> = {};
  const specsMap = new Map<string, SecretSpec>();

  function allocateKey(parts: string[], secretValue: string): string {
    const base = suggestSecretKeyName(parts);
    if (!(base in extractedSecrets) || extractedSecrets[base] === secretValue) {
      extractedSecrets[base] = secretValue;
      specsMap.set(base, {
        key: base,
        description: `Imported secret for ${parts.join('.')}`,
        required: true,
      });
      return base;
    }
    let suffix = 2;
    while (
      `${base}_${suffix}` in extractedSecrets &&
      extractedSecrets[`${base}_${suffix}`] !== secretValue
    ) {
      suffix++;
    }
    const finalKey = `${base}_${suffix}`;
    extractedSecrets[finalKey] = secretValue;
    specsMap.set(finalKey, {
      key: finalKey,
      description: `Imported secret for ${parts.join('.')}`,
      required: true,
    });
    return finalKey;
  }

  function visit(node: unknown, pathParts: string[]): unknown {
    if (typeof node === 'string') {
      const keyName = pathParts[pathParts.length - 1] ?? '';
      if (looksLikeSecretValue(keyName, node)) {
        const bearerMatch = node.match(/^(Bearer\s+)(.+)$/i);
        if (bearerMatch && bearerMatch[1] && bearerMatch[2]) {
          const secretKey = allocateKey([...prefixParts, ...pathParts], bearerMatch[2].trim());
          return `${bearerMatch[1]}\${secret:${secretKey}}`;
        }
        const secretKey = allocateKey([...prefixParts, ...pathParts], node.trim());
        return `\${secret:${secretKey}}`;
      }
      return node;
    }

    if (Array.isArray(node)) {
      return node.map((item, idx) => visit(item, [...pathParts, String(idx)]));
    }

    if (node && typeof node === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node)) {
        out[k] = visit(v, [...pathParts, k]);
      }
      return out;
    }

    return node;
  }

  const scrubbed = visit(input, []) as T;
  return {
    scrubbed,
    extractedSecrets,
    secretSpecs: [...specsMap.values()],
  };
}
