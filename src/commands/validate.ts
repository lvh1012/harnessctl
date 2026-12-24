import pc from 'picocolors';
import { scanRepoForSecrets } from '../core/secret-guard';
import type { RuntimeContext } from '../types/os';
import { loadWorkspaceContext } from './context';

export interface ValidateCommandOptions {
  repo?: string;
  runtime?: RuntimeContext;
}

export async function validateCommand(options: ValidateCommandOptions = {}): Promise<void> {
  const ctx = await loadWorkspaceContext({
    repoPath: options.repo,
    runtime: options.runtime,
  });

  let errorCount = 0;

  if (ctx.validationIssues.length > 0) {
    console.log(pc.red(`Schema validation issues (${ctx.validationIssues.length}):`));
    for (const issue of ctx.validationIssues) {
      console.log(pc.red(`  - ${issue.file}: ${issue.message}`));
    }
    errorCount += ctx.validationIssues.length;
  }

  if (ctx.registry.warnings.length > 0) {
    console.log(pc.red(`Custom adapter validation issues (${ctx.registry.warnings.length}):`));
    for (const w of ctx.registry.warnings) {
      console.log(pc.red(`  - ${w.file}: ${w.message}`));
    }
    errorCount += ctx.registry.warnings.length;
  }

  const secretFindings = await scanRepoForSecrets(ctx.repoPath);
  if (secretFindings.length > 0) {
    console.log(pc.red(`Secret Leak Guard findings (${secretFindings.length}):`));
    for (const f of secretFindings) {
      console.log(pc.red(`  - ${f.filePath}:${f.line} [${f.rule}] ${f.preview}`));
    }
    errorCount += secretFindings.length;
  }

  if (errorCount > 0) {
    process.exitCode = 1;
    return;
  }

  console.log(
    pc.green(
      `SSOT valid! Rules: ${ctx.harness.rules.length}, Skills: ${ctx.harness.skills.length}, Commands: ${ctx.harness.commands.length}, Subagents: ${ctx.harness.subagents.length}, MCP: ${Object.keys(ctx.harness.mcp).length}, Hooks: ${ctx.harness.hooks.length}, Tools: ${ctx.harness.tools.length}.`,
    ),
  );
}
