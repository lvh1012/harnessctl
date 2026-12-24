import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import pc from 'picocolors';
import { adapterListCommand, adapterNewCommand } from './commands/adapter';
import { applyCommand } from './commands/apply';
import { bootstrapGenerateCommand } from './commands/bootstrap';
import { doctorCommand } from './commands/doctor';
import {
  pullCommand,
  pushCommand,
  statusCommand,
  syncCommand,
} from './commands/git-commands';
import { importCommand } from './commands/import';
import { initCommand } from './commands/init';
import { installCommand } from './commands/install';
import { planCommand } from './commands/plan';
import { rollbackCommand } from './commands/rollback';
import {
  secretsListCommand,
  secretsScanCommand,
  secretsSetCommand,
  secretsVaultLockCommand,
  secretsVaultUnlockCommand,
} from './commands/secrets';
import { validateCommand } from './commands/validate';
import { runInteractiveMenu } from './ui/interactive-menu';
import { isInteractiveTty } from './ui/prompts';

const require = createRequire(import.meta.url);
const { version: CLI_VERSION } = require('../package.json') as { version: string };

function collectList(val: string, prev: string[]): string[] {
  return [...prev, ...val.split(',').map((s) => s.trim()).filter(Boolean)];
}

export function buildCli(): Command {
  const program = new Command();

  program
    .name('harnessctl')
    .description(
      'Git-backed Single Source of Truth for AI coding agent harnesses (Claude Code, Codex, Antigravity, Gemini CLI, Copilot & custom adapters)',
    )
    .version(CLI_VERSION);

  program
    .command('init [git-url]')
    .description('Initialize a new SSOT repository or clone an existing one on a new machine')
    .option('-d, --dir <path>', 'Custom directory for SSOT repository')
    .option('-n, --name <name>', 'Name for new harness repository')
    .option('--import', 'Import existing local agent configs after creating SSOT')
    .option('--apply', 'Apply configs immediately after cloning (non-interactive)')
    .option('-y, --yes', 'Skip interactive prompts')
    .action(async (gitUrl, opts) => {
      await initCommand({
        gitUrl,
        dir: opts.dir,
        name: opts.name,
        importExisting: opts.import,
        apply: opts.apply,
        yes: opts.yes,
      });
    });

  program
    .command('plan')
    .alias('diff')
    .description('Preview compiled changes, unified diffs, and compatibility report (dry-run)')
    .option('-t, --target <id>', 'Filter target adapter(s) (repeatable or comma-separated)', collectList, [])
    .option('-r, --repo <path>', 'Override SSOT repository path')
    .option('--no-diff', 'Hide unified file diffs')
    .option('--all', 'Also display unchanged managed files')
    .action(async (opts) => {
      await planCommand({
        target: opts.target,
        repo: opts.repo,
        diff: opts.diff,
        all: opts.all,
      });
    });

  program
    .command('apply')
    .description('Compile and Smart-Merge SSOT configs to enabled coding agents (auto-backups first)')
    .option('-t, --target <id>', 'Filter target adapter(s)', collectList, [])
    .option('-r, --repo <path>', 'Override SSOT repository path')
    .option('--dry-run', 'Show plan without writing any files')
    .option('-f, --force', 'Overwrite drifted managed files (backups are still saved first)')
    .option('-y, --yes', 'Skip confirmation prompts')
    .action(async (opts) => {
      await applyCommand({
        target: opts.target,
        repo: opts.repo,
        dryRun: opts.dryRun,
        force: opts.force,
        yes: opts.yes,
      });
    });

  program
    .command('rollback [backup-id]')
    .description('Restore target agent configs from a timestamped backup snapshot')
    .option('-l, --list', 'List available backup snapshots')
    .option('-y, --yes', 'Skip confirmation prompt')
    .action(async (backupId, opts) => {
      await rollbackCommand({
        backupId,
        list: opts.list,
        yes: opts.yes,
      });
    });

  program
    .command('import')
    .description('Reverse-import existing configs from local coding agents into SSOT (auto-scrubs secrets)')
    .option('--from <agent>', 'Source adapter(s) to scan (repeatable or comma-separated)', collectList, [])
    .option('-r, --repo <path>', 'Override SSOT repository path')
    .option('--dry-run', 'Preview detected items and scrubbed secrets without writing')
    .action(async (opts) => {
      await importCommand({
        from: opts.from,
        repo: opts.repo,
        dryRun: opts.dryRun,
      });
    });

  program
    .command('doctor')
    .description('Check Git health, tools/runtimes, secrets, secret leaks, and target agent drift')
    .option('-r, --repo <path>', 'Override SSOT repository path')
    .action(async (opts) => {
      await doctorCommand({ repo: opts.repo });
    });

  program
    .command('install')
    .description('Install missing CLIs, runtimes, and coding agents declared in tools.yaml')
    .option('--tool <id>', 'Specific tool ID(s) to install', collectList, [])
    .option('--all', 'Install all missing tools without checklist')
    .option('-y, --yes', 'Non-interactive confirmation')
    .option('-r, --repo <path>', 'Override SSOT repository path')
    .action(async (opts) => {
      await installCommand({
        tool: opts.tool,
        all: opts.all,
        yes: opts.yes,
        repo: opts.repo,
      });
    });

  program
    .command('status')
    .description('Show Git sync status of SSOT repo and drift summary across agents')
    .option('-r, --repo <path>', 'Override SSOT repository path')
    .action(async (opts) => {
      await statusCommand({ repo: opts.repo });
    });

  program
    .command('pull')
    .description('Pull latest SSOT changes from Git remote (git pull --rebase)')
    .option('--apply', 'Apply changes locally after pulling')
    .option('-r, --repo <path>', 'Override SSOT repository path')
    .action(async (opts) => {
      await pullCommand({ repo: opts.repo, apply: opts.apply });
    });

  program
    .command('push')
    .description('Run Secret Leak Guard, commit, and push SSOT changes to Git remote')
    .option('-m, --message <msg>', 'Custom Git commit message')
    .option('-r, --repo <path>', 'Override SSOT repository path')
    .action(async (opts) => {
      await pushCommand({ repo: opts.repo, message: opts.message });
    });

  program
    .command('sync')
    .description('Full sync: pull -> Secret Leak Guard -> commit & push -> apply locally')
    .option('-m, --message <msg>', 'Custom Git commit message')
    .option('--no-apply', 'Skip applying changes locally after Git sync')
    .option('-r, --repo <path>', 'Override SSOT repository path')
    .action(async (opts) => {
      await syncCommand({
        repo: opts.repo,
        message: opts.message,
        apply: opts.apply,
      });
    });

  const secretsCmd = program
    .command('secrets')
    .description('Manage local secrets, encrypted Git vault (AES-256-GCM), and leak scanner');

  secretsCmd
    .command('list')
    .description('List declared secrets and resolution source (values are never printed)')
    .option('-r, --repo <path>', 'Override SSOT repository path')
    .action(async (opts) => {
      await secretsListCommand({ repo: opts.repo });
    });

  secretsCmd
    .command('set <key>')
    .description('Store a secret value locally in ~/.harnessctl/secrets.env')
    .option('--value <val>', 'Secret value (non-interactive)')
    .option('-r, --repo <path>', 'Override SSOT repository path')
    .action(async (key, opts) => {
      await secretsSetCommand(key, { value: opts.value, repo: opts.repo });
    });

  secretsCmd
    .command('scan')
    .description('Scan SSOT repository for accidentally exposed plaintext secrets')
    .option('-r, --repo <path>', 'Override SSOT repository path')
    .action(async (opts) => {
      await secretsScanCommand({ repo: opts.repo });
    });

  const vaultCmd = secretsCmd
    .command('vault')
    .description('Encrypt/decrypt secrets into secrets.enc.json for safe Git storage');

  vaultCmd
    .command('lock')
    .description('Encrypt ~/.harnessctl/secrets.env -> <repo>/secrets.enc.json')
    .option('--passphrase <pass>', 'Master passphrase (non-interactive)')
    .option('-r, --repo <path>', 'Override SSOT repository path')
    .action(async (opts) => {
      await secretsVaultLockCommand({ passphrase: opts.passphrase, repo: opts.repo });
    });

  vaultCmd
    .command('unlock')
    .description('Decrypt <repo>/secrets.enc.json -> ~/.harnessctl/secrets.env')
    .option('--passphrase <pass>', 'Master passphrase (non-interactive)')
    .option('-r, --repo <path>', 'Override SSOT repository path')
    .action(async (opts) => {
      await secretsVaultUnlockCommand({ passphrase: opts.passphrase, repo: opts.repo });
    });

  const adapterCmd = program
    .command('adapter')
    .description('Inspect built-in adapters or create custom adapters for any coding agent');

  adapterCmd
    .command('list')
    .description('List all built-in, declarative YAML, and JS plugin adapters')
    .option('-r, --repo <path>', 'Override SSOT repository path')
    .action(async (opts) => {
      await adapterListCommand({ repo: opts.repo });
    });

  adapterCmd
    .command('new <id>')
    .description('Scaffold a new custom adapter (.adapter.yaml or .adapter.mjs) in your SSOT repo')
    .option('--type <type>', 'Adapter type: yaml or plugin')
    .option('-r, --repo <path>', 'Override SSOT repository path')
    .action(async (id, opts) => {
      await adapterNewCommand({ id, type: opts.type, repo: opts.repo });
    });

  program
    .command('validate')
    .description('Validate all SSOT YAML/Markdown schemas, custom adapters, and secret hygiene')
    .option('-r, --repo <path>', 'Override SSOT repository path')
    .action(async (opts) => {
      await validateCommand({ repo: opts.repo });
    });

  const bootstrapCmd = program
    .command('bootstrap')
    .description('Generate fresh-machine bootstrap scripts (Windows PowerShell & macOS/Linux Bash)');

  bootstrapCmd
    .command('generate')
    .description('Generate bootstrap/bootstrap.ps1 and bootstrap/bootstrap.sh in your SSOT repo')
    .option('--repo-url <url>', 'Git repo URL embedded as default in bootstrap scripts')
    .option('-r, --repo <path>', 'Override SSOT repository path')
    .action(async (opts) => {
      await bootstrapGenerateCommand({ repo: opts.repo, repoUrl: opts.repoUrl });
    });

  return program;
}

async function main(): Promise<void> {
  const program = buildCli();

  // Launch interactive TUI menu when invoked with no subcommand in a TTY
  if (process.argv.length <= 2) {
    if (isInteractiveTty()) {
      await runInteractiveMenu();
      return;
    }
    program.outputHelp();
    return;
  }

  await program.parseAsync(process.argv);
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(entry);
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  main().catch((err) => {
    console.error(pc.red(`Error: ${err instanceof Error ? err.message : String(err)}`));
    process.exit(1);
  });
}
