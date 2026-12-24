import * as p from '@clack/prompts';
import pc from 'picocolors';
import { applyPlan } from '../core/applier';
import { writeLocalConfig } from '../core/paths';
import { buildApplyPlan } from '../core/planner';
import { readLocalSecretsEnv } from '../core/secret-resolver';
import type { RuntimeContext } from '../types/os';
import { printApplyPlan } from '../ui/diff-printer';
import { isInteractiveTty, promptMissingSecrets, unwrapPrompt } from '../ui/prompts';
import { loadWorkspaceContext, selectAdaptersForCommand } from './context';

export interface ApplyCommandOptions {
  target?: string[];
  repo?: string;
  dryRun?: boolean;
  force?: boolean;
  yes?: boolean;
  runtime?: RuntimeContext;
}

export async function applyCommand(options: ApplyCommandOptions = {}): Promise<void> {
  const ctx = await loadWorkspaceContext({
    repoPath: options.repo,
    runtime: options.runtime,
  });

  const { adapters, unknownTargets } = selectAdaptersForCommand(ctx, options.target);
  if (unknownTargets.length > 0) {
    console.log(pc.yellow(`Warning: unknown target adapter(s): ${unknownTargets.join(', ')}`));
  }

  let plan = await buildApplyPlan({
    harness: ctx.harness,
    adapters,
    runtime: ctx.runtime,
    secretStore: ctx.secretStore,
  });

  // If secrets are missing in interactive mode, offer to enter them before applying
  if (plan.missingSecrets.length > 0 && isInteractiveTty() && !options.dryRun && !options.yes) {
    const added = await promptMissingSecrets(
      plan.missingSecrets,
      ctx.harness.secrets,
      ctx.runtime,
    );
    if (Object.keys(added).length > 0) {
      ctx.secretStore.localEnv = await readLocalSecretsEnv(ctx.runtime.homeDir);
      plan = await buildApplyPlan({
        harness: ctx.harness,
        adapters,
        runtime: ctx.runtime,
        secretStore: ctx.secretStore,
      });
    }
  }

  printApplyPlan(plan, { showDiffs: true });

  const pendingChanges =
    plan.summary.create + plan.summary.update + plan.summary.prune + plan.summary.delete;

  if (pendingChanges === 0) {
    console.log(pc.green('Everything is already up to date.'));
    return;
  }

  if (options.dryRun) {
    console.log(pc.cyan('Dry-run complete. No files were modified.'));
    return;
  }

  let effectiveForce = Boolean(options.force);
  const skipTargetKeys = new Set<string>();

  const driftedOps = plan.operations.filter((o) => o.driftDetected && o.action !== 'unchanged');
  if (driftedOps.length > 0 && !effectiveForce) {
    if (!isInteractiveTty() || options.yes) {
      console.log(
        pc.red(
          `Blocked by ${driftedOps.length} drifted target file(s). Review diff above or re-run with --force (a backup is always saved first).`,
        ),
      );
      process.exitCode = 1;
      return;
    }

    const choice = unwrapPrompt(
      await p.select({
        message: `${driftedOps.length} target file(s) have local changes outside harnessctl. How would you like to proceed?`,
        options: [
          {
            value: 'overwrite',
            label: 'Overwrite with SSOT (automatic backup saved first)',
          },
          {
            value: 'skip',
            label: 'Skip drifted files, apply only clean changes',
          },
          {
            value: 'abort',
            label: 'Abort without making changes',
          },
        ],
      }),
    );

    if (choice === 'abort') {
      p.cancel('Apply aborted.');
      return;
    }
    if (choice === 'overwrite') {
      effectiveForce = true;
    } else if (choice === 'skip') {
      for (const op of driftedOps) skipTargetKeys.add(op.targetKey);
    }
  }

  if (!options.yes && isInteractiveTty()) {
    const confirmed = unwrapPrompt(
      await p.confirm({
        message: `Apply ${pendingChanges - skipTargetKeys.size} change(s) across ${adapters.length} target(s)? (Automatic backup will be created)`,
        initialValue: true,
      }),
    );
    if (!confirmed) {
      p.cancel('Apply cancelled.');
      return;
    }
  }

  const result = await applyPlan(plan, {
    homeDir: ctx.runtime.homeDir,
    force: effectiveForce,
    skipTargetKeys,
  });

  if (result.blockedByDrift.length > 0) {
    console.log(pc.red(`Apply blocked by ${result.blockedByDrift.length} drifted file(s).`));
    process.exitCode = 1;
    return;
  }

  if (ctx.localConfig) {
    await writeLocalConfig(ctx.runtime.homeDir, {
      ...ctx.localConfig,
      lastApplyAt: new Date().toISOString(),
    });
  }

  console.log(
    pc.green(
      `Applied ${result.appliedCount} file(s), deleted ${result.deletedCount} file(s), skipped ${result.skippedCount}.`,
    ),
  );
  if (result.backupId) {
    console.log(pc.dim(`Backup saved: ${result.backupId} (restore anytime with \`harnessctl rollback ${result.backupId}\`)`));
  }
}
