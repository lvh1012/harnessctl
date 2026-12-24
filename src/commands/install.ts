import * as p from '@clack/prompts';
import pc from 'picocolors';
import {
  buildInstallCommand,
  checkTool,
  resolveInstallSpec,
  runInstallTool,
} from '../core/tools-runner';
import type { RuntimeContext } from '../types/os';
import { isInteractiveTty, unwrapPrompt } from '../ui/prompts';
import { loadWorkspaceContext } from './context';

export interface InstallCommandOptions {
  tool?: string[];
  all?: boolean;
  yes?: boolean;
  repo?: string;
  runtime?: RuntimeContext;
}

export async function installCommand(options: InstallCommandOptions = {}): Promise<void> {
  const ctx = await loadWorkspaceContext({
    repoPath: options.repo,
    runtime: options.runtime,
  });

  if (ctx.harness.tools.length === 0) {
    console.log(pc.yellow('No tools declared in tools.yaml.'));
    return;
  }

  const checks = await Promise.all(ctx.harness.tools.map((t) => checkTool(t)));
  const candidates =
    options.tool && options.tool.length > 0
      ? checks.filter((c) => options.tool!.includes(c.tool.id))
      : checks.filter((c) => !c.installed || !c.meetsMinVersion);

  if (candidates.length === 0) {
    console.log(pc.green('All tools declared in tools.yaml are already installed and meet version requirements.'));
    return;
  }

  let selectedIds: string[];
  if (options.all || options.yes || !isInteractiveTty()) {
    selectedIds = candidates.map((c) => c.tool.id);
  } else {
    selectedIds = unwrapPrompt(
      await p.multiselect({
        message: 'Select missing tools to install:',
        options: candidates.map((c) => {
          const spec = resolveInstallSpec(c.tool, ctx.runtime.platform);
          const cmdHint = spec
            ? buildInstallCommand(spec, ctx.runtime.platform).displayCommand
            : `no installer for ${ctx.runtime.platform}`;
          return {
            value: c.tool.id,
            label: `${c.tool.name} (${c.tool.id})`,
            hint: cmdHint,
          };
        }),
        required: false,
      }),
    );
  }

  if (selectedIds.length === 0) {
    console.log(pc.dim('No tools selected.'));
    return;
  }

  for (const id of selectedIds) {
    const item = checks.find((c) => c.tool.id === id);
    if (!item) continue;
    const spec = resolveInstallSpec(item.tool, ctx.runtime.platform);
    if (!spec) {
      console.log(
        pc.yellow(`Skipping '${id}': no installer configured for ${ctx.runtime.platform}.`),
      );
      continue;
    }

    const cmd = buildInstallCommand(spec, ctx.runtime.platform);
    console.log(pc.cyan(`\nInstalling ${item.tool.name} via: ${cmd.displayCommand}`));
    const result = await runInstallTool(item.tool, ctx.runtime.platform);
    if (result.success) {
      console.log(
        pc.green(
          `Installed ${item.tool.name}${result.checkAfter.version ? ` (v${result.checkAfter.version})` : ''}.`,
        ),
      );
    } else {
      console.log(
        pc.red(
          `Install command exited with code ${result.exitCode}. You may need to open a new terminal for PATH updates.`,
        ),
      );
    }
  }
}
