import * as p from '@clack/prompts';
import pc from 'picocolors';
import { scanRepoForSecrets } from '../core/secret-guard';
import {
  extractSecretRefs,
  readLocalSecretsEnv,
  resolveSecretStatus,
  writeLocalSecretsEnv,
} from '../core/secret-resolver';
import { hasVaultFile, readVaultFile, writeVaultFile } from '../core/vault';
import type { RuntimeContext } from '../types/os';
import { isInteractiveTty, unwrapPrompt } from '../ui/prompts';
import { loadWorkspaceContext } from './context';

export interface SecretsCmdOptions {
  repo?: string;
  passphrase?: string;
  value?: string;
  runtime?: RuntimeContext;
}

export async function secretsListCommand(options: SecretsCmdOptions = {}): Promise<void> {
  const ctx = await loadWorkspaceContext({
    repoPath: options.repo,
    runtime: options.runtime,
  });

  const keys = new Set<string>([
    ...ctx.harness.secrets.map((s) => s.key),
    ...Object.keys(ctx.secretStore.localEnv),
    ...extractSecretRefs(ctx.harness.mcp),
    ...extractSecretRefs(ctx.harness.hooks),
    ...extractSecretRefs(ctx.harness.overrides),
  ]);
  for (const srv of Object.values(ctx.harness.mcp)) {
    if (srv.bearerTokenSecret) keys.add(srv.bearerTokenSecret);
  }

  const specByKey = new Map(ctx.harness.secrets.map((s) => [s.key, s]));
  const vaultExists = await hasVaultFile(ctx.repoPath);

  console.log('');
  console.log(pc.bold('Secrets Status (values are never printed):'));
  console.log(
    `  Encrypted Vault: ${vaultExists ? pc.green('secrets.enc.json present') : pc.dim('none')}`,
  );
  console.log('');

  if (keys.size === 0) {
    console.log(pc.dim('  No secrets declared or stored yet.'));
    return;
  }

  for (const key of [...keys].sort()) {
    const st = resolveSecretStatus(key, ctx.secretStore);
    const spec = specByKey.get(key);
    const badge = st.present
      ? pc.green(`[${st.source.toUpperCase()}]`.padEnd(9))
      : pc.yellow('[MISSING]');
    const desc = spec?.description ? pc.dim(` — ${spec.description}`) : '';
    console.log(`  ${badge} ${pc.bold(key)}${desc}`);
  }
  console.log('');
}

export async function secretsSetCommand(
  key: string,
  options: SecretsCmdOptions = {},
): Promise<void> {
  const ctx = await loadWorkspaceContext({
    repoPath: options.repo,
    runtime: options.runtime,
  });

  let secretVal = options.value;
  if (!secretVal) {
    if (!isInteractiveTty()) {
      throw new Error('Provide --value in non-interactive mode.');
    }
    secretVal = unwrapPrompt(
      await p.password({
        message: `Enter secret value for ${key}:`,
        validate: (v) => (!v.trim() ? 'Secret value cannot be empty.' : undefined),
      }),
    );
  }

  const existing = await readLocalSecretsEnv(ctx.runtime.homeDir);
  existing[key] = secretVal.trim();
  const savedPath = await writeLocalSecretsEnv(ctx.runtime.homeDir, existing, ctx.runtime.platform);
  console.log(pc.green(`Saved '${key}' locally in ${savedPath} (never committed to Git).`));
}

export async function secretsVaultLockCommand(options: SecretsCmdOptions = {}): Promise<void> {
  const ctx = await loadWorkspaceContext({
    repoPath: options.repo,
    runtime: options.runtime,
  });

  const localSecrets = await readLocalSecretsEnv(ctx.runtime.homeDir);
  if (Object.keys(localSecrets).length === 0) {
    console.log(
      pc.yellow('No local secrets found in ~/.harnessctl/secrets.env. Add secrets first with `harnessctl secrets set <KEY>`.'),
    );
    return;
  }

  let passphrase = options.passphrase;
  if (!passphrase) {
    if (!isInteractiveTty()) {
      throw new Error('Provide --passphrase in non-interactive mode.');
    }
    passphrase = unwrapPrompt(
      await p.password({
        message: 'Enter master passphrase to encrypt vault (min 4 chars):',
        validate: (v) => (v.length < 4 ? 'Passphrase must be at least 4 characters.' : undefined),
      }),
    );
    const confirmPass = unwrapPrompt(
      await p.password({
        message: 'Confirm master passphrase:',
      }),
    );
    if (passphrase !== confirmPass) {
      throw new Error('Passphrases do not match.');
    }
  }

  const vaultPath = await writeVaultFile(ctx.repoPath, localSecrets, passphrase);
  console.log(
    pc.green(
      `Encrypted ${Object.keys(localSecrets).length} secret(s) with AES-256-GCM + Argon2id -> ${vaultPath}`,
    ),
  );
  console.log(pc.dim('Safe to commit & push secrets.enc.json to your private Git repository.'));
}

export async function secretsVaultUnlockCommand(options: SecretsCmdOptions = {}): Promise<void> {
  const ctx = await loadWorkspaceContext({
    repoPath: options.repo,
    runtime: options.runtime,
  });

  if (!(await hasVaultFile(ctx.repoPath))) {
    throw new Error(`No encrypted vault file found in ${ctx.repoPath}.`);
  }

  let passphrase = options.passphrase;
  if (!passphrase) {
    if (!isInteractiveTty()) {
      throw new Error('Provide --passphrase in non-interactive mode.');
    }
    passphrase = unwrapPrompt(
      await p.password({
        message: 'Enter master passphrase to unlock vault:',
      }),
    );
  }

  const decrypted = await readVaultFile(ctx.repoPath, passphrase);
  const existing = await readLocalSecretsEnv(ctx.runtime.homeDir);
  const savedPath = await writeLocalSecretsEnv(
    ctx.runtime.homeDir,
    { ...existing, ...decrypted },
    ctx.runtime.platform,
  );
  console.log(
    pc.green(
      `Unlocked ${Object.keys(decrypted).length} secret(s) into local ${savedPath}.`,
    ),
  );
}

export async function secretsScanCommand(options: SecretsCmdOptions = {}): Promise<void> {
  const ctx = await loadWorkspaceContext({
    repoPath: options.repo,
    runtime: options.runtime,
  });

  const findings = await scanRepoForSecrets(ctx.repoPath);
  if (findings.length === 0) {
    console.log(pc.green('Secret Leak Guard: clean! 0 plaintext secrets detected in SSOT repo.'));
    return;
  }

  console.log(pc.red(`Secret Leak Guard found ${findings.length} potential secret(s):`));
  for (const f of findings) {
    console.log(pc.red(`  - ${f.filePath}:${f.line} [${f.rule}] ${f.preview}`));
  }
  process.exitCode = 1;
}
