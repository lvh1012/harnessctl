import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import YAML from 'yaml';
import {
  DeclarativeAdapterSpecSchema,
  type AgentAdapter,
} from '../types/adapter';
import { isDirectory } from '../core/paths';
import { createDeclarativeAdapter } from './declarative-engine';
import { agentsStandardAdapter } from './builtin/agents-standard';
import { antigravityAdapter } from './builtin/antigravity';
import { claudeCodeAdapter } from './builtin/claude-code';
import { codexAdapter } from './builtin/codex';
import { copilotAdapter } from './builtin/copilot';
import { geminiCliAdapter } from './builtin/gemini-cli';

export interface AdapterLoadWarning {
  file: string;
  message: string;
}

export interface AdapterRegistry {
  adapters: Map<string, AgentAdapter>;
  warnings: AdapterLoadWarning[];
}

export function getBuiltinAdapters(): AgentAdapter[] {
  return [
    agentsStandardAdapter,
    claudeCodeAdapter,
    codexAdapter,
    antigravityAdapter,
    geminiCliAdapter,
    copilotAdapter,
  ];
}

function isValidPluginAdapter(candidate: unknown): candidate is AgentAdapter {
  if (!candidate || typeof candidate !== 'object') return false;
  const obj = candidate as Record<string, unknown>;
  return (
    typeof obj.id === 'string' &&
    typeof obj.displayName === 'string' &&
    typeof obj.detect === 'function' &&
    typeof obj.compile === 'function'
  );
}

export async function loadAdapterRegistry(repoPath?: string): Promise<AdapterRegistry> {
  const adapters = new Map<string, AgentAdapter>();
  const warnings: AdapterLoadWarning[] = [];

  for (const builtin of getBuiltinAdapters()) {
    adapters.set(builtin.id, builtin);
  }

  if (!repoPath) {
    return { adapters, warnings };
  }

  const customDir = path.join(repoPath, 'adapters');
  if (!(await isDirectory(customDir))) {
    return { adapters, warnings };
  }

  const entries = (await fs.readdir(customDir, { withFileTypes: true }))
    .filter((e) => e.isFile())
    .sort((a, b) => a.name.localeCompare(b.name));

  // 1. Load declarative YAML specs (*.adapter.yaml / *.adapter.yml)
  for (const entry of entries) {
    if (!/\.adapter\.ya?ml$/i.test(entry.name)) continue;
    const fullPath = path.join(customDir, entry.name);
    try {
      const raw = await fs.readFile(fullPath, 'utf8');
      const parsed = YAML.parse(raw);
      const spec = DeclarativeAdapterSpecSchema.parse(parsed);
      adapters.set(spec.id, createDeclarativeAdapter(spec));
    } catch (err) {
      warnings.push({
        file: `adapters/${entry.name}`,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 2. Load JS/ESM plugin adapters (*.adapter.mjs / *.adapter.js)
  for (const entry of entries) {
    if (!/\.adapter\.(?:mjs|js)$/i.test(entry.name)) continue;
    const fullPath = path.join(customDir, entry.name);
    try {
      const mod = (await import(pathToFileURL(fullPath).href)) as Record<string, unknown>;
      const exported = mod.default ?? mod.adapter;
      const instance = typeof exported === 'function' ? await exported() : exported;
      if (!isValidPluginAdapter(instance)) {
        warnings.push({
          file: `adapters/${entry.name}`,
          message: 'Plugin adapter must default-export an object implementing AgentAdapter (id, displayName, detect, compile).',
        });
        continue;
      }
      adapters.set(instance.id, {
        ...instance,
        source: 'plugin-js',
      });
    } catch (err) {
      warnings.push({
        file: `adapters/${entry.name}`,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { adapters, warnings };
}

export function resolveSelectedAdapters(
  registry: AdapterRegistry,
  targetIds: string[],
): { selected: AgentAdapter[]; unknownTargets: string[] } {
  const selected: AgentAdapter[] = [];
  const unknownTargets: string[] = [];

  for (const id of targetIds) {
    const adapter = registry.adapters.get(id);
    if (adapter) {
      selected.push(adapter);
    } else {
      unknownTargets.push(id);
    }
  }

  return { selected, unknownTargets };
}
