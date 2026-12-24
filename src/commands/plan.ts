import pc from 'picocolors';
import { buildApplyPlan } from '../core/planner';
import type { RuntimeContext } from '../types/os';
import { printApplyPlan } from '../ui/diff-printer';
import { loadWorkspaceContext, selectAdaptersForCommand } from './context';

export interface PlanCommandOptions {
  target?: string[];
  repo?: string;
  diff?: boolean;
  all?: boolean;
  runtime?: RuntimeContext;
}

export async function planCommand(options: PlanCommandOptions = {}): Promise<void> {
  const ctx = await loadWorkspaceContext({
    repoPath: options.repo,
    runtime: options.runtime,
  });

  if (ctx.validationIssues.length > 0) {
    console.log(pc.yellow('Schema warnings/errors in SSOT repo:'));
    for (const issue of ctx.validationIssues) {
      console.log(`  - ${pc.yellow(issue.file)}: ${issue.message}`);
    }
  }

  if (ctx.registry.warnings.length > 0) {
    console.log(pc.yellow('Custom adapter load warnings:'));
    for (const w of ctx.registry.warnings) {
      console.log(`  - ${pc.yellow(w.file)}: ${w.message}`);
    }
  }

  const { adapters, unknownTargets } = selectAdaptersForCommand(ctx, options.target);
  if (unknownTargets.length > 0) {
    console.log(pc.yellow(`Unknown target adapter(s): ${unknownTargets.join(', ')}`));
  }

  const plan = await buildApplyPlan({
    harness: ctx.harness,
    adapters,
    runtime: ctx.runtime,
    secretStore: ctx.secretStore,
  });

  printApplyPlan(plan, {
    showDiffs: options.diff ?? true,
    showUnchanged: options.all ?? false,
  });
}
