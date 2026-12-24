import pc from 'picocolors';
import { loadAdapterRegistry } from '../adapters/registry';
import { scaffoldSsotRepo } from '../core/loader';
import { fileExists, getHarnessPaths, writeLocalConfig } from '../core/paths';
import { runImport } from '../importer/importer';
import { createRuntimeContext, type RuntimeContext } from '../types/os';
import { resolveRepoPath } from './context';
import path from 'node:path';

export interface ImportCommandOptions {
  from?: string[];
  repo?: string;
  dryRun?: boolean;
  runtime?: RuntimeContext;
}

export async function importCommand(options: ImportCommandOptions = {}): Promise<void> {
  const runtime = options.runtime ?? createRuntimeContext();
  const { repoPath, localConfig } = await resolveRepoPath(runtime, options.repo);

  const hasRepo = await fileExists(path.join(repoPath, 'harness.yaml'));
  if (!hasRepo && !options.dryRun) {
    await scaffoldSsotRepo(repoPath);
    if (!localConfig) {
      await writeLocalConfig(runtime.homeDir, {
        version: 1,
        repoPath,
      });
    }
    console.log(pc.cyan(`Scaffolded new SSOT repository at ${repoPath}`));
  }

  const registry = await loadAdapterRegistry(hasRepo ? repoPath : undefined);
  const allAdapters = [...registry.adapters.values()];
  const selected =
    options.from && options.from.length > 0
      ? allAdapters.filter((a) => options.from!.includes(a.id))
      : allAdapters;

  const summary = await runImport({
    repoPath: hasRepo ? repoPath : getHarnessPaths(runtime.homeDir).defaultRepoDir,
    adapters: selected,
    runtime,
    dryRun: options.dryRun ?? false,
  });

  console.log('');
  console.log(
    pc.bold(
      summary.dryRun
        ? 'Import Preview (dry-run — no files written):'
        : `Imported existing agent configs into ${repoPath}:`,
    ),
  );
  console.log(`  Scanned adapters : ${summary.scannedAdapters.join(', ')}`);
  console.log(
    `  Rules            : ${summary.rules.length}` +
      (summary.rules.length > 0 ? pc.dim(` (${summary.rules.map((r) => r.id).join(', ')})`) : ''),
  );
  console.log(
    `  Skills           : ${summary.skills.length}` +
      (summary.skills.length > 0 ? pc.dim(` (${summary.skills.map((s) => s.name).join(', ')})`) : ''),
  );
  console.log(
    `  Commands         : ${summary.commands.length}` +
      (summary.commands.length > 0 ? pc.dim(` (${summary.commands.map((c) => c.name).join(', ')})`) : ''),
  );
  console.log(
    `  Subagents        : ${summary.subagents.length}` +
      (summary.subagents.length > 0 ? pc.dim(` (${summary.subagents.map((s) => s.name).join(', ')})`) : ''),
  );
  console.log(
    `  MCP Servers      : ${summary.mcpServers.length}` +
      (summary.mcpServers.length > 0
        ? pc.dim(` (${summary.mcpServers.map((m) => m.name).join(', ')})`)
        : ''),
  );
  console.log(
    `  Hooks            : ${summary.hooks.length}` +
      (summary.hooks.length > 0 ? pc.dim(` (${summary.hooks.map((h) => h.id).join(', ')})`) : ''),
  );
  console.log(
    `  Agent Overrides  : ${summary.overrides.length}` +
      (summary.overrides.length > 0 ? pc.dim(` (${summary.overrides.join(', ')})`) : ''),
  );

  if (summary.scrubbedSecretKeys.length > 0) {
    console.log('');
    console.log(
      pc.green(
        `  Secret Guard auto-scrubbed ${summary.scrubbedSecretKeys.length} secret(s) into placeholders (raw values NEVER written to SSOT):`,
      ),
    );
    for (const key of summary.scrubbedSecretKeys) {
      console.log(`    - \${secret:${key}}`);
    }
  }

  if (summary.notes.length > 0) {
    console.log('');
    console.log(pc.dim('Notes:'));
    for (const note of summary.notes) {
      console.log(pc.dim(`  - ${note}`));
    }
  }
  console.log('');
}
