import pc from 'picocolors';
import { gitStatus } from '../core/git';
import { buildApplyPlan } from '../core/planner';
import { scanRepoForSecrets } from '../core/secret-guard';
import { extractSecretRefs, resolveSecretStatus } from '../core/secret-resolver';
import { checkTool } from '../core/tools-runner';
import { hasVaultFile } from '../core/vault';
import type { RuntimeContext } from '../types/os';
import { printDiagnostics, printToolChecks } from '../ui/diff-printer';
import { loadWorkspaceContext, selectAdaptersForCommand } from './context';

export interface DoctorCommandOptions {
  repo?: string;
  runtime?: RuntimeContext;
}

export async function doctorCommand(options: DoctorCommandOptions = {}): Promise<void> {
  const ctx = await loadWorkspaceContext({
    repoPath: options.repo,
    runtime: options.runtime,
  });

  console.log('');
  console.log(pc.bold(`harnessctl doctor (${ctx.runtime.platform})`));
  console.log(pc.dim(`SSOT repo: ${ctx.repoPath}`));
  console.log('');

  // 1. Git health
  console.log(pc.bold('1. Git Repository'));
  const gStatus = await gitStatus(ctx.repoPath);
  if (!gStatus.isRepo) {
    console.log(`  ${pc.yellow('[WARN]')} Not a git repository yet. Run \`git init\` or \`harnessctl init\`.`);
  } else {
    console.log(
      `  ${pc.green('[OK]')} Branch: ${pc.cyan(gStatus.branch)}` +
        (gStatus.remoteUrl ? ` -> ${pc.dim(gStatus.remoteUrl)}` : pc.yellow(' (no remote set)')),
    );
    if (!gStatus.clean) {
      console.log(
        `  ${pc.yellow('[DIRTY]')} staged: ${gStatus.staged.length}, modified: ${gStatus.unstaged.length}, untracked: ${gStatus.untracked.length}`,
      );
    }
    if (gStatus.ahead > 0 || gStatus.behind > 0) {
      console.log(`  ${pc.cyan('[SYNC]')} ahead ${gStatus.ahead}, behind ${gStatus.behind}`);
    }
  }
  console.log('');

  // 2. Tools & Runtimes
  console.log(pc.bold('2. Tools & Runtimes (tools.yaml)'));
  const toolChecks = await Promise.all(ctx.harness.tools.map((t) => checkTool(t)));
  printToolChecks(toolChecks);
  const missingTools = toolChecks.filter((t) => !t.installed || !t.meetsMinVersion);
  if (missingTools.length > 0) {
    console.log(pc.dim(`  Tip: run \`harnessctl install\` to install missing tools.`));
  }
  console.log('');

  // 3. Secrets & Leak Guard
  console.log(pc.bold('3. Secrets & Security'));
  const allSecretKeys = new Set<string>([
    ...ctx.harness.secrets.map((s) => s.key),
    ...extractSecretRefs(ctx.harness.mcp),
    ...extractSecretRefs(ctx.harness.hooks),
    ...extractSecretRefs(ctx.harness.overrides),
  ]);
  for (const srv of Object.values(ctx.harness.mcp)) {
    if (srv.bearerTokenSecret) allSecretKeys.add(srv.bearerTokenSecret);
  }
  const vaultPresent = await hasVaultFile(ctx.repoPath);
  console.log(`  Encrypted Vault : ${vaultPresent ? pc.green('present (secrets.enc.json)') : pc.dim('not configured')}`);
  for (const key of [...allSecretKeys].sort()) {
    const st = resolveSecretStatus(key, ctx.secretStore);
    const badge = st.present ? pc.green(`[${st.source.toUpperCase()}]`) : pc.yellow('[MISSING]');
    console.log(`  ${badge.padEnd(11)} ${key}`);
  }
  const findings = await scanRepoForSecrets(ctx.repoPath);
  if (findings.length > 0) {
    console.log(pc.red(`  [ALERT] Secret Leak Guard detected ${findings.length} potential plaintext secret(s) in repo!`));
    for (const f of findings.slice(0, 10)) {
      console.log(pc.red(`    - ${f.filePath}:${f.line} (${f.rule}: ${f.preview})`));
    }
  } else {
    console.log(`  ${pc.green('[OK]')} Secret Leak Guard: 0 plaintext secrets detected in SSOT repo.`);
  }
  console.log('');

  // 4. Target Agents & Drift
  console.log(pc.bold('4. Target Coding Agents & Drift'));
  const { adapters, unknownTargets } = selectAdaptersForCommand(ctx);
  if (unknownTargets.length > 0) {
    console.log(pc.yellow(`  [WARN] Unknown targets in harness.yaml: ${unknownTargets.join(', ')}`));
  }

  for (const adapter of adapters) {
    const det = await adapter.detect(ctx.runtime);
    const badge = det.installed ? pc.green('DETECTED') : pc.dim('NOT FOUND');
    console.log(
      `  [${badge.padEnd(9)}] ${pc.bold(adapter.id.padEnd(16))} ${adapter.displayName} ${pc.dim(`(${adapter.source})`)}`,
    );
  }

  const plan = await buildApplyPlan({
    harness: ctx.harness,
    adapters,
    runtime: ctx.runtime,
    secretStore: ctx.secretStore,
  });
  const pending =
    plan.summary.create + plan.summary.update + plan.summary.prune + plan.summary.delete;
  console.log('');
  if (pending === 0) {
    console.log(`  ${pc.green('[OK]')} All managed target configs are in sync with SSOT.`);
  } else {
    console.log(
      `  ${pc.yellow('[PENDING]')} ${pending} target change(s) pending (create: ${plan.summary.create}, update: ${plan.summary.update}, prune: ${plan.summary.prune}, delete: ${plan.summary.delete}, drift: ${plan.summary.drifted}).`,
    );
    console.log(pc.dim('  Tip: run `harnessctl plan` to inspect diffs or `harnessctl apply` to apply.'));
  }
  console.log('');

  if (plan.diagnostics.length > 0) {
    printDiagnostics(plan.diagnostics);
  }
}
