import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadAdapterRegistry, resolveSelectedAdapters } from '../../src/adapters/registry';
import { applyPlan } from '../../src/core/applier';
import { loadCanonicalHarness, scaffoldSsotRepo } from '../../src/core/loader';
import { buildApplyPlan } from '../../src/core/planner';
import { createRuntimeContext } from '../../src/types/os';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('hybrid custom adapters (Declarative YAML + JS Plugin)', () => {
  it('loads and compiles a declarative YAML adapter (Cursor) and a JS ESM plugin (OpenCode) from SSOT repo', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harnessctl-custom-repo-'));
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harnessctl-custom-home-'));
    tempDirs.push(repoDir, homeDir);

    await scaffoldSsotRepo(repoDir, {
      targets: ['cursor', 'opencode'],
    });

    await fs.writeFile(
      path.join(repoDir, 'mcp.yaml'),
      `servers:
  docs:
    transport: http
    url: "https://docs.example.com/mcp"
`,
      'utf8',
    );

    // 1. Drop a declarative YAML adapter for Cursor
    const cursorPreset = await fs.readFile(
      path.resolve('src/adapters/presets/cursor.adapter.yaml'),
      'utf8',
    );
    await fs.writeFile(path.join(repoDir, 'adapters', 'cursor.adapter.yaml'), cursorPreset, 'utf8');

    // 2. Drop a JS ESM plugin adapter for OpenCode
    const openCodePlugin = `
import path from 'node:path';
export default {
  id: 'opencode',
  displayName: 'OpenCode (Custom Plugin)',
  capabilities: { rules: true, skills: false, commands: false, subagents: false, mcp: true, hooks: false, overrides: false },
  async detect(ctx) {
    return { installed: false, detectedPaths: [path.join(ctx.homeDir, '.config', 'opencode')] };
  },
  async compile(ir, ctx) {
    const outPath = path.join(ctx.runtime.homeDir, '.config', 'opencode', 'opencode.json');
    const mcp = {};
    for (const [name, srv] of Object.entries(ir.mcp)) {
      mcp[name] = { type: 'remote', url: srv.url };
    }
    return {
      adapterId: 'opencode',
      operations: [
        {
          kind: 'merge-structured',
          adapterId: 'opencode',
          targetPath: outPath,
          format: 'json',
          managedPaths: { '/mcp': mcp },
          managedId: 'opencode:mcp',
        },
      ],
      diagnostics: [],
    };
  },
};
`;
    await fs.writeFile(
      path.join(repoDir, 'adapters', 'opencode.adapter.mjs'),
      openCodePlugin,
      'utf8',
    );

    const { harness, issues } = await loadCanonicalHarness(repoDir);
    expect(issues).toHaveLength(0);

    const registry = await loadAdapterRegistry(repoDir);
    expect(registry.warnings).toHaveLength(0);
    expect(registry.adapters.get('cursor')?.source).toBe('declarative-yaml');
    expect(registry.adapters.get('opencode')?.source).toBe('plugin-js');

    const { selected, unknownTargets } = resolveSelectedAdapters(registry, harness.manifest.targets);
    expect(unknownTargets).toHaveLength(0);
    expect(selected).toHaveLength(2);

    const runtime = createRuntimeContext({ homeDir, platform: 'linux', env: {} });
    const plan = await buildApplyPlan({
      harness,
      adapters: selected,
      runtime,
      secretStore: { localEnv: {}, vaultSecrets: {}, processEnv: {} },
    });

    await applyPlan(plan, { homeDir });

    const cursorRule = await fs.readFile(
      path.join(homeDir, '.cursor', 'rules', 'harness-global.mdc'),
      'utf8',
    );
    expect(cursorRule).toContain('alwaysApply: true');
    expect(cursorRule).toContain('Core Agent Guidelines');

    const cursorMcp = JSON.parse(await fs.readFile(path.join(homeDir, '.cursor', 'mcp.json'), 'utf8'));
    expect(cursorMcp.mcpServers.docs.url).toBe('https://docs.example.com/mcp');

    const opencodeJson = JSON.parse(
      await fs.readFile(path.join(homeDir, '.config', 'opencode', 'opencode.json'), 'utf8'),
    );
    expect(opencodeJson.mcp.docs).toEqual({ type: 'remote', url: 'https://docs.example.com/mcp' });
  });
});
