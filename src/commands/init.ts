import fs from 'node:fs/promises';
import path from 'node:path';
import * as p from '@clack/prompts';
import pc from 'picocolors';
import { getBuiltinAdapters } from '../adapters/registry';
import { generateBootstrapScripts } from '../core/bootstrap-gen';
import {
  gitClone,
  gitInit,
  gitSetRemote,
  isGitAvailable,
  isGitRepo,
} from '../core/git';
import { scaffoldSsotRepo } from '../core/loader';
import {
  ensureDir,
  expandHome,
  fileExists,
  getHarnessPaths,
  writeLocalConfig,
} from '../core/paths';
import {
  readLocalSecretsEnv,
  writeLocalSecretsEnv,
} from '../core/secret-resolver';
import { hasVaultFile, readVaultFile } from '../core/vault';
import { DEFAULT_BUILTIN_TARGETS } from '../types/canonical';
import { createRuntimeContext, type RuntimeContext } from '../types/os';
import { isInteractiveTty, unwrapPrompt } from '../ui/prompts';
import { applyCommand } from './apply';
import { doctorCommand } from './doctor';
import { importCommand } from './import';
import { installCommand } from './install';

export interface InitCommandOptions {
  gitUrl?: string;
  dir?: string;
  name?: string;
  importExisting?: boolean;
  apply?: boolean;
  yes?: boolean;
  runtime?: RuntimeContext;
}

export async function initCommand(options: InitCommandOptions = {}): Promise<void> {
  const runtime = options.runtime ?? createRuntimeContext();
  const harnessPaths = getHarnessPaths(runtime.homeDir);
  const interactive = isInteractiveTty() && !options.yes;

  let mode: 'clone' | 'new' = options.gitUrl ? 'clone' : 'new';
  let gitUrl = options.gitUrl;

  if (!gitUrl && interactive) {
    p.intro(pc.bgCyan(pc.black(' harnessctl setup wizard ')));
    mode = unwrapPrompt(
      await p.select({
        message: 'How do you want to initialize harnessctl on this machine?',
        options: [
          {
            value: 'new',
            label: 'Create a new SSOT repository (capture configs from this machine)',
            hint: 'First-time setup',
          },
          {
            value: 'clone',
            label: 'Clone an existing harness Git repository (new computer setup)',
            hint: 'Restore tools, secrets & agent configs',
          },
        ],
      }),
    );

    if (mode === 'clone') {
      gitUrl = unwrapPrompt(
        await p.text({
          message: 'Enter your private harness Git repository URL:',
          placeholder: 'git@github.com:username/my-agent-harness.git',
          validate: (val) => (!val.trim() ? 'Repository URL is required.' : undefined),
        }),
      );
    }
  }

  const repoPath = options.dir
    ? expandHome(options.dir, runtime.homeDir)
    : harnessPaths.defaultRepoDir;

  if (mode === 'clone' && gitUrl) {
    if (!(await isGitAvailable())) {
      throw new Error('Git is not installed or not in PATH. Please install Git first.');
    }

    if (await fileExists(path.join(repoPath, 'harness.yaml'))) {
      console.log(pc.yellow(`SSOT repo already exists at ${repoPath}; linking config to it.`));
    } else {
      await ensureDir(path.dirname(repoPath));
      // Remove empty target directory if it exists
      const exists = await fileExists(repoPath);
      if (exists) {
        const items = await fs.readdir(repoPath);
        if (items.length === 0) {
          await fs.rmdir(repoPath);
        }
      }
      console.log(pc.cyan(`Cloning ${gitUrl} -> ${repoPath}...`));
      await gitClone(gitUrl, repoPath);
    }

    await writeLocalConfig(runtime.homeDir, {
      version: 1,
      repoPath,
      repoUrl: gitUrl,
      lastSyncAt: new Date().toISOString(),
    });

    console.log(pc.green(`Linked SSOT repository at ${repoPath}`));

    // Offer vault unlock if secrets.enc.json exists
    if ((await hasVaultFile(repoPath)) && interactive) {
      const unlockNow = unwrapPrompt(
        await p.confirm({
          message: 'Encrypted vault (secrets.enc.json) detected. Unlock into local secrets now?',
          initialValue: true,
        }),
      );
      if (unlockNow) {
        const pass = unwrapPrompt(
          await p.password({
            message: 'Enter vault master passphrase:',
          }),
        );
        try {
          const decrypted = await readVaultFile(repoPath, pass);
          const existing = await readLocalSecretsEnv(runtime.homeDir);
          await writeLocalSecretsEnv(
            runtime.homeDir,
            { ...existing, ...decrypted },
            runtime.platform,
          );
          p.log.success(
            `Unlocked ${Object.keys(decrypted).length} secret(s) into ~/.harnessctl/secrets.env`,
          );
        } catch (err) {
          p.log.error(err instanceof Error ? err.message : String(err));
        }
      }
    }

    // Run doctor & offer tool installation
    if (interactive) {
      await doctorCommand({ repo: repoPath, runtime });

      const doInstall = unwrapPrompt(
        await p.confirm({
          message: 'Check and install any missing tools/CLIs from tools.yaml now?',
          initialValue: true,
        }),
      );
      if (doInstall) {
        await installCommand({ repo: repoPath, runtime });
      }

      const doApply = unwrapPrompt(
        await p.confirm({
          message: 'Preview and apply harness configs to your coding agents now?',
          initialValue: true,
        }),
      );
      if (doApply) {
        await applyCommand({ repo: repoPath, runtime });
      }
      p.outro(pc.green('New machine setup complete!'));
    } else if (options.apply) {
      await applyCommand({ repo: repoPath, yes: true, runtime });
    }
    return;
  }

  // Mode: Create new SSOT repository on current machine
  let harnessName = options.name ?? 'my-agent-harness';
  let selectedTargets: string[] = [...DEFAULT_BUILTIN_TARGETS];
  let remoteUrl: string | undefined;

  if (interactive) {
    harnessName = unwrapPrompt(
      await p.text({
        message: 'Name for your harness repository:',
        initialValue: harnessName,
      }),
    );

    const builtins = getBuiltinAdapters();
    const detections = await Promise.all(builtins.map((a) => a.detect(runtime)));
    selectedTargets = unwrapPrompt(
      await p.multiselect({
        message: 'Select coding agents to manage from this SSOT:',
        options: builtins.map((a, idx) => ({
          value: a.id,
          label: `${a.displayName}`,
          hint: detections[idx]?.installed ? 'detected on this machine' : 'not yet detected',
        })),
        initialValues: [...DEFAULT_BUILTIN_TARGETS],
        required: true,
      }),
    );

    const maybeRemote = unwrapPrompt(
      await p.text({
        message: 'Optional Git remote URL for syncing (leave blank to add later):',
        placeholder: 'git@github.com:username/my-agent-harness.git',
      }),
    );
    remoteUrl = maybeRemote.trim() || undefined;
  }

  await scaffoldSsotRepo(repoPath, {
    name: harnessName,
    targets: selectedTargets,
  });

  await generateBootstrapScripts(repoPath, remoteUrl);

  if ((await isGitAvailable()) && !(await isGitRepo(repoPath))) {
    await gitInit(repoPath);
    if (remoteUrl) {
      await gitSetRemote(repoPath, remoteUrl);
    }
  }

  await writeLocalConfig(runtime.homeDir, {
    version: 1,
    repoPath,
    repoUrl: remoteUrl,
  });

  console.log(pc.green(`Initialized harnessctl SSOT repository at ${repoPath}`));

  const shouldImport =
    options.importExisting ??
    (interactive
      ? unwrapPrompt(
          await p.confirm({
            message:
              'Scan and import existing configs from ~/.claude, ~/.codex, ~/.gemini, ~/.copilot, ~/.agents into your SSOT now? (Secrets are auto-scrubbed)',
            initialValue: true,
          }),
        )
      : false);

  if (shouldImport) {
    await importCommand({ repo: repoPath, runtime });
  }

  if (interactive) {
    p.outro(
      pc.green(
        `Done! Review files in ${repoPath}, then run \`harnessctl plan\` / \`harnessctl push\`.`,
      ),
    );
  }
}
