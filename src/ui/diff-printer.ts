import pc from 'picocolors';
import type { CompatibilityDiagnostic } from '../types/adapter';
import type { ApplyPlan, PlannedOperation } from '../core/planner';
import type { ToolCheckResult } from '../core/tools-runner';

export function formatActionBadge(action: PlannedOperation['action']): string {
  switch (action) {
    case 'create':
      return pc.green('[CREATE]');
    case 'update':
      return pc.yellow('[UPDATE]');
    case 'prune':
      return pc.magenta('[PRUNE] ');
    case 'delete':
      return pc.red('[DELETE]');
    case 'unchanged':
      return pc.dim('[OK]    ');
  }
}

export function colorizeUnifiedDiff(diffText: string): string {
  return diffText
    .split(/\r?\n/)
    .map((line) => {
      if (line.startsWith('+++') || line.startsWith('---')) return pc.bold(line);
      if (line.startsWith('@@')) return pc.cyan(line);
      if (line.startsWith('+')) return pc.green(line);
      if (line.startsWith('-')) return pc.red(line);
      return pc.dim(line);
    })
    .join('\n');
}

export function printApplyPlan(plan: ApplyPlan, options?: { showDiffs?: boolean; showUnchanged?: boolean }): void {
  const showDiffs = options?.showDiffs ?? true;
  const showUnchanged = options?.showUnchanged ?? false;

  console.log('');
  console.log(pc.bold(`Plan for targets: ${plan.adapterIds.join(', ')}`));
  console.log(
    `  ${pc.green(`+${plan.summary.create} create`)}  ` +
      `${pc.yellow(`~${plan.summary.update} update`)}  ` +
      `${pc.magenta(`-${plan.summary.prune} prune`)}  ` +
      `${pc.red(`x${plan.summary.delete} delete`)}  ` +
      `${pc.dim(`=${plan.summary.unchanged} unchanged`)}` +
      (plan.summary.drifted > 0 ? `  ${pc.bgRed(pc.white(` ! ${plan.summary.drifted} DRIFT `))}` : ''),
  );
  console.log('');

  for (const op of plan.operations) {
    if (op.action === 'unchanged' && !showUnchanged) continue;
    const driftTag = op.driftDetected ? pc.red(' [DRIFT]') : '';
    console.log(
      `${formatActionBadge(op.action)} ${pc.cyan(`[${op.adapterId}]`)} ${op.targetPath}${driftTag}`,
    );
    if (op.driftDetected && op.driftReason) {
      console.log(`         ${pc.red(op.driftReason)}`);
    }
    if (showDiffs && op.diff) {
      console.log(colorizeUnifiedDiff(op.diff));
      console.log('');
    }
  }

  if (plan.missingSecrets.length > 0) {
    console.log(pc.yellow(pc.bold('Missing secrets:')));
    for (const key of plan.missingSecrets) {
      console.log(`  - ${pc.yellow(key)} (set via \`harnessctl secrets set ${key}\` or unlock vault)`);
    }
    console.log('');
  }

  printDiagnostics(plan.diagnostics);
}

export function printDiagnostics(diagnostics: CompatibilityDiagnostic[]): void {
  if (diagnostics.length === 0) return;
  console.log(pc.bold('Compatibility Report:'));
  for (const d of diagnostics) {
    const badge =
      d.severity === 'warning'
        ? pc.yellow('[WARN]   ')
        : d.severity === 'skipped'
          ? pc.dim('[SKIPPED]')
          : pc.blue('[INFO]   ');
    const scope = d.itemName ? `${d.adapterId}/${d.feature}/${d.itemName}` : `${d.adapterId}/${d.feature}`;
    console.log(`  ${badge} ${pc.cyan(scope)}: ${d.message}`);
  }
  console.log('');
}

export function printToolChecks(results: ToolCheckResult[]): void {
  if (results.length === 0) {
    console.log(pc.dim('  No tools declared in tools.yaml.'));
    return;
  }
  for (const r of results) {
    const status = r.installed
      ? r.meetsMinVersion
        ? pc.green('OK  ')
        : pc.yellow('OLD ')
      : r.tool.required
        ? pc.red('MISS')
        : pc.yellow('OPT ');
    const ver = r.version ? pc.dim(`v${r.version}`) : r.installed ? pc.dim('installed') : pc.dim('not found');
    const min = r.tool.verify.minVersion ? pc.dim(` (min >= ${r.tool.verify.minVersion})`) : '';
    console.log(
      `  [${status}] ${pc.bold(r.tool.id.padEnd(14))} ${r.tool.name.padEnd(26)} ${ver}${min}`,
    );
  }
}
