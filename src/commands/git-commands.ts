import pc from 'picocolors';
import {
  gitAddCommit,
  gitPullRebase,
  gitPush,
  gitStatus,
} from '../core/git';
import { writeLocalConfig } from '../core/paths';
import { buildApplyPlan } from '../core/planner';
import { scanRepoForSecrets } from '../core/secret-guard';
import type { RuntimeContext } from '../types/os';
import { applyCommand } from './apply';
import { loadWorkspaceContext, selectAdaptersForCommand } from './context';

export interface GitCmdOptions {
  repo?: string;
  message?: string;
  apply?: boolean;
  skipSecretScan?: boolean;
  runtime?: RuntimeContext;
}

export async function statusCommand(options: GitCmdOptions = {}): Promise<void> {
  const ctx = await loadWorkspaceContext({
    repoPath: options.repo,
    runtime: options.runtime,
  });

  const g = await gitStatus(ctx.repoPath);
  console.log('');
  console.log(pc.bold('SSOT Git Repository Status'));
  console.log(`  Path   : ${ctx.repoPath}`);
  if (!g.isRepo) {
    console.log(`  Git    : ${pc.yellow('not initialized')}`);
  } else {
    console.log(`  Branch : ${pc.cyan(g.branch)} (ahead ${g.ahead}, behind ${g.behind})`);
    console.log(`  Remote : ${g.remoteUrl ? pc.dim(g.remoteUrl) : pc.yellow('none')}`);
    if (g.clean) {
      console.log(`  Tree   : ${pc.green('clean')}`);
    } else {
      console.log(
        `  Tree   : ${pc.yellow(`staged=${g.staged.length}, modified=${g.unstaged.length}, untracked=${g.untracked.length}`)}`,
      );
      for (const f of [...g.staged, ...g.unstaged, ...g.untracked].slice(0, 20)) {
        console.log(`    - ${f}`);
      }
    }
  }

  const { adapters } = selectAdaptersForCommand(ctx);
  const plan = await buildApplyPlan({
    harness: ctx.harness,
    adapters,
    runtime: ctx.runtime,
    secretStore: ctx.secretStore,
  });
  const pending =
    plan.summary.create + plan.summary.update + plan.summary.prune + plan.summary.delete;

  console.log('');
  console.log(pc.bold('Target Agent Sync Status'));
  console.log(
    `  Targets: ${plan.adapterIds.join(', ')} | ` +
      (pending === 0
        ? pc.green('in sync')
        : pc.yellow(`${pending} pending change(s), ${plan.summary.drifted} drifted`)),
  );
  console.log('');
}

export async function pullCommand(options: GitCmdOptions = {}): Promise<void> {
  const ctx = await loadWorkspaceContext({
    repoPath: options.repo,
    runtime: options.runtime,
  });

  console.log(pc.cyan(`Pulling latest SSOT from remote into ${ctx.repoPath}...`));
  const res = await gitPullRebase(ctx.repoPath);
  if (res.stdout) console.log(pc.dim(res.stdout));

  if (ctx.localConfig) {
    await writeLocalConfig(ctx.runtime.homeDir, {
      ...ctx.localConfig,
      lastSyncAt: new Date().toISOString(),
    });
  }
  console.log(pc.green('Pulled latest SSOT changes.'));

  if (options.apply) {
    await applyCommand({ repo: ctx.repoPath, runtime: ctx.runtime });
  }
}

export async function pushCommand(options: GitCmdOptions = {}): Promise<void> {
  const ctx = await loadWorkspaceContext({
    repoPath: options.repo,
    runtime: options.runtime,
  });

  if (!options.skipSecretScan) {
    const findings = await scanRepoForSecrets(ctx.repoPath);
    if (findings.length > 0) {
      console.log(
        pc.red(
          `BLOCKED by Secret Leak Guard: found ${findings.length} potential plaintext secret(s) in SSOT repo!`,
        ),
      );
      for (const f of findings) {
        console.log(pc.red(`  - ${f.filePath}:${f.line} [${f.rule}] ${f.preview}`));
      }
      console.log(
        pc.yellow(
          'Replace plaintext secrets with ${secret:KEY_NAME} and store real values in ~/.harnessctl/secrets.env (or encrypt with `harnessctl secrets vault lock`).',
        ),
      );
      process.exitCode = 1;
      return;
    }
  }

  const msg = options.message ?? `chore(harness): sync SSOT (${new Date().toISOString().slice(0, 16)})`;
  const commitRes = await gitAddCommit(ctx.repoPath, msg);
  if (commitRes.committed) {
    console.log(pc.green(`Committed SSOT changes: "${msg}"`));
  } else {
    console.log(pc.dim('Working tree clean; pushing any unpushed commits...'));
  }

  const status = await gitStatus(ctx.repoPath);
  if (!status.remoteUrl) {
    console.log(
      pc.yellow(
        `No Git remote configured yet. Add one with: git -C "${ctx.repoPath}" remote add origin <url>`,
      ),
    );
    return;
  }

  const pushRes = await gitPush(ctx.repoPath);
  if (pushRes.stdout) console.log(pc.dim(pushRes.stdout));
  if (ctx.localConfig) {
    await writeLocalConfig(ctx.runtime.homeDir, {
      ...ctx.localConfig,
      lastSyncAt: new Date().toISOString(),
    });
  }
  console.log(pc.green('Pushed SSOT changes to Git remote.'));
}

export async function syncCommand(options: GitCmdOptions = {}): Promise<void> {
  const ctx = await loadWorkspaceContext({
    repoPath: options.repo,
    runtime: options.runtime,
  });

  const status = await gitStatus(ctx.repoPath);
  if (status.remoteUrl && status.clean) {
    await pullCommand({ repo: ctx.repoPath, runtime: ctx.runtime });
  }

  await pushCommand({
    repo: ctx.repoPath,
    message: options.message,
    skipSecretScan: options.skipSecretScan,
    runtime: ctx.runtime,
  });

  if (process.exitCode && process.exitCode !== 0) return;

  if (options.apply !== false) {
    await applyCommand({ repo: ctx.repoPath, runtime: ctx.runtime });
  }
}
