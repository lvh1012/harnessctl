import * as p from '@clack/prompts';
import type { SecretSpec } from '../types/canonical';
import type { RuntimeContext } from '../types/os';
import { readLocalSecretsEnv, writeLocalSecretsEnv } from '../core/secret-resolver';

export function isInteractiveTty(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

export function unwrapPrompt<T>(value: T | symbol): T {
  if (p.isCancel(value)) {
    p.cancel('Operation cancelled.');
    process.exit(0);
  }
  return value;
}

export async function promptMissingSecrets(
  missingKeys: string[],
  specs: SecretSpec[],
  runtime: RuntimeContext,
): Promise<Record<string, string>> {
  if (missingKeys.length === 0 || !isInteractiveTty()) {
    return {};
  }

  const specByKey = new Map(specs.map((s) => [s.key, s]));
  const proceed = unwrapPrompt(
    await p.confirm({
      message: `${missingKeys.length} secret(s) are missing (${missingKeys.join(', ')}). Enter them now and save locally to ~/.harnessctl/secrets.env?`,
      initialValue: true,
    }),
  );

  if (!proceed) return {};

  const entered: Record<string, string> = {};
  for (const key of missingKeys) {
    const spec = specByKey.get(key);
    const hint = [spec?.description, spec?.url].filter(Boolean).join(' — ');
    const val = unwrapPrompt(
      await p.password({
        message: hint ? `Enter value for ${key} (${hint}):` : `Enter value for ${key}:`,
      }),
    );
    if (val && val.trim()) {
      entered[key] = val.trim();
    }
  }

  if (Object.keys(entered).length > 0) {
    const existing = await readLocalSecretsEnv(runtime.homeDir);
    await writeLocalSecretsEnv(runtime.homeDir, { ...existing, ...entered }, runtime.platform);
    p.log.success(`Saved ${Object.keys(entered).length} secret(s) locally to ~/.harnessctl/secrets.env`);
  }

  return entered;
}
