import pc from 'picocolors';
import { generateBootstrapScripts } from '../core/bootstrap-gen';
import { gitGetRemoteUrl } from '../core/git';
import type { RuntimeContext } from '../types/os';
import { loadWorkspaceContext } from './context';

export interface BootstrapCommandOptions {
  repo?: string;
  repoUrl?: string;
  runtime?: RuntimeContext;
}

export async function bootstrapGenerateCommand(
  options: BootstrapCommandOptions = {},
): Promise<void> {
  const ctx = await loadWorkspaceContext({
    repoPath: options.repo,
    runtime: options.runtime,
  });

  const detectedRemote =
    options.repoUrl ?? ctx.localConfig?.repoUrl ?? (await gitGetRemoteUrl(ctx.repoPath));

  const { ps1Path, shPath } = await generateBootstrapScripts(ctx.repoPath, detectedRemote);
  console.log(pc.green('Generated fresh-machine bootstrap scripts:'));
  console.log(`  Windows     : ${ps1Path}`);
  console.log(`  macOS/Linux : ${shPath}`);
}
