import fs from 'node:fs/promises';
import path from 'node:path';
import type { Platform } from '../types/os';
import { ensureDir, fileExists, getHarnessPaths } from './paths';

const PLACEHOLDER_REGEX = /\$\{(secret|env):([A-Za-z_][A-Za-z0-9_]*)\}/g;

export interface SecretStore {
  localEnv: Record<string, string>;
  vaultSecrets: Record<string, string>;
  processEnv: Record<string, string | undefined>;
}

export type SecretSource = 'env' | 'local' | 'vault' | 'missing';

export interface SecretStatus {
  key: string;
  source: SecretSource;
  present: boolean;
}

export function parseEnvFile(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
      if (rawLine.slice(eqIdx + 1).trim().startsWith('"')) {
        val = val
          .replace(/\\n/g, '\n')
          .replace(/\\r/g, '\r')
          .replace(/\\"/g, '"')
          .replace(/\\\\/g, '\\');
      }
    }
    if (key) {
      result[key] = val;
    }
  }
  return result;
}

export function serializeEnvFile(values: Record<string, string>): string {
  const keys = Object.keys(values).sort();
  const lines = [
    '# harnessctl local secrets (machine-only, NEVER commit to Git)',
    '',
  ];
  for (const key of keys) {
    const raw = values[key] ?? '';
    const escaped = raw
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\r/g, '\\r')
      .replace(/\n/g, '\\n');
    lines.push(`${key}="${escaped}"`);
  }
  return lines.join('\n') + '\n';
}

export async function readLocalSecretsEnv(homeDir: string): Promise<Record<string, string>> {
  const { secretsEnvPath } = getHarnessPaths(homeDir);
  if (!(await fileExists(secretsEnvPath))) {
    return {};
  }
  const content = await fs.readFile(secretsEnvPath, 'utf8');
  return parseEnvFile(content);
}

export async function writeLocalSecretsEnv(
  homeDir: string,
  values: Record<string, string>,
  platform: Platform = process.platform === 'win32' ? 'windows' : 'linux',
): Promise<string> {
  const { secretsEnvPath } = getHarnessPaths(homeDir);
  await ensureDir(path.dirname(secretsEnvPath));
  await fs.writeFile(secretsEnvPath, serializeEnvFile(values), 'utf8');
  if (platform !== 'windows') {
    await fs.chmod(secretsEnvPath, 0o600).catch(() => undefined);
  }
  return secretsEnvPath;
}

export function extractSecretRefs(value: unknown): string[] {
  const refs = new Set<string>();

  function visit(node: unknown): void {
    if (typeof node === 'string') {
      for (const match of node.matchAll(PLACEHOLDER_REGEX)) {
        if (match[1] === 'secret' && match[2]) {
          refs.add(match[2]);
        }
      }
    } else if (Array.isArray(node)) {
      for (const item of node) visit(item);
    } else if (node && typeof node === 'object') {
      for (const v of Object.values(node)) visit(v);
    }
  }

  visit(value);
  return [...refs].sort();
}

export function resolveSecretStatus(key: string, store: SecretStore): SecretStatus {
  if (store.processEnv[key] !== undefined && store.processEnv[key] !== '') {
    return { key, source: 'env', present: true };
  }
  if (store.localEnv[key] !== undefined && store.localEnv[key] !== '') {
    return { key, source: 'local', present: true };
  }
  if (store.vaultSecrets[key] !== undefined && store.vaultSecrets[key] !== '') {
    return { key, source: 'vault', present: true };
  }
  return { key, source: 'missing', present: false };
}

export function getResolvedSecret(key: string, store: SecretStore): string | undefined {
  if (store.processEnv[key] !== undefined && store.processEnv[key] !== '') {
    return store.processEnv[key];
  }
  if (store.localEnv[key] !== undefined && store.localEnv[key] !== '') {
    return store.localEnv[key];
  }
  if (store.vaultSecrets[key] !== undefined && store.vaultSecrets[key] !== '') {
    return store.vaultSecrets[key];
  }
  return undefined;
}

export function resolvePlaceholdersInString(
  input: string,
  store: SecretStore,
  options?: { missing?: Set<string> },
): string {
  return input.replace(PLACEHOLDER_REGEX, (full, kind: string, key: string) => {
    if (kind === 'env') {
      const envVal = store.processEnv[key];
      if (envVal !== undefined) return envVal;
      return full;
    }
    const secretVal = getResolvedSecret(key, store);
    if (secretVal !== undefined) return secretVal;
    options?.missing?.add(key);
    return full;
  });
}

export function resolvePlaceholdersDeep<T>(
  input: T,
  store: SecretStore,
  options?: { missing?: Set<string> },
): T {
  if (typeof input === 'string') {
    return resolvePlaceholdersInString(input, store, options) as unknown as T;
  }
  if (Array.isArray(input)) {
    return input.map((item) => resolvePlaceholdersDeep(item, store, options)) as unknown as T;
  }
  if (input && typeof input === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input)) {
      out[k] = resolvePlaceholdersDeep(v, store, options);
    }
    return out as T;
  }
  return input;
}

export function collectSensitiveValues(store: SecretStore, keys: Iterable<string>): string[] {
  const vals = new Set<string>();
  for (const key of keys) {
    const v = getResolvedSecret(key, store);
    if (v && v.length >= 4) {
      vals.add(v);
    }
  }
  for (const v of Object.values(store.localEnv)) {
    if (v && v.length >= 4) vals.add(v);
  }
  for (const v of Object.values(store.vaultSecrets)) {
    if (v && v.length >= 4) vals.add(v);
  }
  // Longest first to avoid partial replacement artifacts
  return [...vals].sort((a, b) => b.length - a.length);
}

export function maskSecretsInText(text: string, secretValues: string[]): string {
  let out = text;
  for (const secret of secretValues) {
    if (secret.length >= 4 && out.includes(secret)) {
      out = out.split(secret).join('***REDACTED***');
    }
  }
  return out;
}
