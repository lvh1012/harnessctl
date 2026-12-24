import path from 'node:path';
import type { AgentAdapter } from '../types/adapter';
import type { CanonicalHarness } from '../types/canonical';
import { createRuntimeContext, type RuntimeContext } from '../types/os';
import type { LocalConfig } from '../types/state';
import {
  loadAdapterRegistry,
  resolveSelectedAdapters,
  type AdapterRegistry,
} from '../adapters/registry';
import { loadCanonicalHarness, type ValidationIssue } from '../core/loader';
import {
  expandHome,
  fileExists,
  getHarnessPaths,
  readLocalConfig,
} from '../core/paths';
import { readLocalSecretsEnv, type SecretStore } from '../core/secret-resolver';

export interface LoadedWorkspaceContext {
  runtime: RuntimeContext;
  localConfig: LocalConfig | null;
  repoPath: string;
  harness: CanonicalHarness;
  validationIssues: ValidationIssue[];
  registry: AdapterRegistry;
  secretStore: SecretStore;
}

export async function resolveRepoPath(
  runtime: RuntimeContext,
  overrideRepoPath?: string,
): Promise<{ repoPath: string; localConfig: LocalConfig | null }> {
  const localConfig = await readLocalConfig(runtime.homeDir);
  if (overrideRepoPath) {
    return { repoPath: expandHome(overrideRepoPath, runtime.homeDir), localConfig };
  }
  if (localConfig?.repoPath) {
    return { repoPath: path.resolve(localConfig.repoPath), localConfig };
  }
  const { defaultRepoDir } = getHarnessPaths(runtime.homeDir);
  return { repoPath: defaultRepoDir, localConfig };
}

export async function loadWorkspaceContext(options?: {
  repoPath?: string;
  runtime?: RuntimeContext;
  vaultSecrets?: Record<string, string>;
}): Promise<LoadedWorkspaceContext> {
  const runtime = options?.runtime ?? createRuntimeContext();
  const { repoPath, localConfig } = await resolveRepoPath(runtime, options?.repoPath);

  if (!(await fileExists(path.join(repoPath, 'harness.yaml')))) {
    throw new Error(
      `No harnessctl SSOT repository found at '${repoPath}'. Run \`harnessctl init\` to set up or clone your repository.`,
    );
  }

  const { harness, issues } = await loadCanonicalHarness(repoPath);
  const registry = await loadAdapterRegistry(repoPath);
  const localEnv = await readLocalSecretsEnv(runtime.homeDir);

  return {
    runtime,
    localConfig,
    repoPath,
    harness,
    validationIssues: issues,
    registry,
    secretStore: {
      localEnv,
      vaultSecrets: options?.vaultSecrets ?? {},
      processEnv: runtime.env,
    },
  };
}

export function selectAdaptersForCommand(
  ctx: LoadedWorkspaceContext,
  explicitTargets?: string[],
): { adapters: AgentAdapter[]; unknownTargets: string[] } {
  const requested =
    explicitTargets && explicitTargets.length > 0
      ? explicitTargets
      : ctx.harness.manifest.targets;
  const { selected, unknownTargets } = resolveSelectedAdapters(ctx.registry, requested);
  return { adapters: selected, unknownTargets };
}
