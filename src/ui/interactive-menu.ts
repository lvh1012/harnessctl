import path from 'node:path';
import * as p from '@clack/prompts';
import pc from 'picocolors';
import { adapterListCommand, adapterNewCommand } from '../commands/adapter';
import { applyCommand } from '../commands/apply';
import { resolveRepoPath } from '../commands/context';
import { doctorCommand } from '../commands/doctor';
import { pullCommand, pushCommand, statusCommand, syncCommand } from '../commands/git-commands';
import { importCommand } from '../commands/import';
import { initCommand } from '../commands/init';
import { installCommand } from '../commands/install';
import { planCommand } from '../commands/plan';
import { rollbackCommand } from '../commands/rollback';
import {
  secretsListCommand,
  secretsScanCommand,
  secretsSetCommand,
  secretsVaultLockCommand,
  secretsVaultUnlockCommand,
} from '../commands/secrets';
import { fileExists } from '../core/paths';
import { createRuntimeContext } from '../types/os';
import { unwrapPrompt } from './prompts';

export async function runInteractiveMenu(): Promise<void> {
  const runtime = createRuntimeContext();
  const { repoPath } = await resolveRepoPath(runtime);
  const initialized = await fileExists(path.join(repoPath, 'harness.yaml'));

  if (!initialized) {
    await initCommand({ runtime });
    return;
  }

  p.intro(pc.bgCyan(pc.black(' harnessctl — Agent Harness Control Center ')));
  p.log.info(`SSOT repo: ${pc.dim(repoPath)} (${runtime.platform})`);

  let running = true;
  while (running) {
    const action = unwrapPrompt(
      await p.select({
        message: 'What would you like to do?',
        options: [
          { value: 'doctor', label: 'Doctor — Check tools, secrets, git & agent drift' },
          { value: 'plan', label: 'Plan / Diff — Preview compiled changes across agents' },
          { value: 'apply', label: 'Apply — Compile & Smart-Merge SSOT to coding agents' },
          { value: 'sync', label: 'Git Sync — Pull, Secret-Guard scan, push & apply' },
          { value: 'install', label: 'Install Tools — Install missing CLIs/runtimes (tools.yaml)' },
          { value: 'import', label: 'Import — Capture existing local agent configs into SSOT' },
          { value: 'secrets', label: 'Secrets & Vault — Manage API keys and AES-256-GCM vault' },
          { value: 'adapters', label: 'Adapters — List or scaffold custom coding agent adapters' },
          { value: 'rollback', label: 'Rollback — Restore a previous backup snapshot' },
          { value: 'status', label: 'Status — Quick Git & target sync status' },
          { value: 'exit', label: 'Exit' },
        ],
      }),
    );

    try {
      switch (action) {
        case 'doctor':
          await doctorCommand({ runtime });
          break;
        case 'plan':
          await planCommand({ runtime });
          break;
        case 'apply':
          await applyCommand({ runtime });
          break;
        case 'sync':
          await syncCommand({ runtime });
          break;
        case 'install':
          await installCommand({ runtime });
          break;
        case 'import': {
          const dry = unwrapPrompt(
            await p.confirm({
              message: 'Run as dry-run preview first?',
              initialValue: true,
            }),
          );
          await importCommand({ dryRun: dry, runtime });
          break;
        }
        case 'secrets': {
          const secAction = unwrapPrompt(
            await p.select({
              message: 'Secrets & Encrypted Vault:',
              options: [
                { value: 'list', label: 'List secrets status' },
                { value: 'set', label: 'Set a local secret value' },
                { value: 'lock', label: 'Lock (encrypt) local secrets into Git vault' },
                { value: 'unlock', label: 'Unlock (decrypt) Git vault into local machine' },
                { value: 'scan', label: 'Run Secret Leak Guard scan on SSOT repo' },
                { value: 'back', label: 'Back' },
              ],
            }),
          );
          if (secAction === 'list') await secretsListCommand({ runtime });
          else if (secAction === 'set') {
            const key = unwrapPrompt(
              await p.text({
                message: 'Secret key name (UPPER_SNAKE_CASE):',
                validate: (v) =>
                  /^[A-Z][A-Z0-9_]*$/.test(v.trim())
                    ? undefined
                    : 'Must be UPPER_SNAKE_CASE (e.g. GITHUB_TOKEN)',
              }),
            );
            await secretsSetCommand(key.trim(), { runtime });
          } else if (secAction === 'lock') await secretsVaultLockCommand({ runtime });
          else if (secAction === 'unlock') await secretsVaultUnlockCommand({ runtime });
          else if (secAction === 'scan') await secretsScanCommand({ runtime });
          break;
        }
        case 'adapters': {
          const adAction = unwrapPrompt(
            await p.select({
              message: 'Agent Adapters:',
              options: [
                { value: 'list', label: 'List built-in and custom adapters' },
                { value: 'new', label: 'Scaffold a new custom adapter (YAML or JS plugin)' },
                { value: 'pull', label: 'Pull latest SSOT from Git remote' },
                { value: 'push', label: 'Commit & push SSOT to Git remote' },
                { value: 'back', label: 'Back' },
              ],
            }),
          );
          if (adAction === 'list') await adapterListCommand({ runtime });
          else if (adAction === 'new') {
            const id = unwrapPrompt(
              await p.text({
                message: 'New adapter ID (lowercase kebab-case, e.g. cursor, opencode, windsurf):',
                validate: (v) =>
                  /^[a-z0-9-]+$/.test(v.trim()) ? undefined : 'Use lowercase letters, digits, hyphens.',
              }),
            );
            await adapterNewCommand({ id: id.trim(), runtime });
          } else if (adAction === 'pull') await pullCommand({ runtime });
          else if (adAction === 'push') await pushCommand({ runtime });
          break;
        }
        case 'rollback':
          await rollbackCommand({ runtime });
          break;
        case 'status':
          await statusCommand({ runtime });
          break;
        case 'exit':
          running = false;
          break;
      }
    } catch (err) {
      p.log.error(err instanceof Error ? err.message : String(err));
    }
  }

  p.outro('Goodbye!');
}
