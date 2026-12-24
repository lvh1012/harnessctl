import fs from 'node:fs/promises';
import path from 'node:path';
import * as p from '@clack/prompts';
import pc from 'picocolors';
import YAML from 'yaml';
import { loadAdapterRegistry } from '../adapters/registry';
import { ensureDir, fileExists } from '../core/paths';
import { createRuntimeContext, type RuntimeContext } from '../types/os';
import { isInteractiveTty, unwrapPrompt } from '../ui/prompts';
import { resolveRepoPath } from './context';

export interface AdapterListOptions {
  repo?: string;
  runtime?: RuntimeContext;
}

export interface AdapterNewOptions {
  id: string;
  type?: 'yaml' | 'plugin';
  repo?: string;
  runtime?: RuntimeContext;
}

export async function adapterListCommand(options: AdapterListOptions = {}): Promise<void> {
  const runtime = options.runtime ?? createRuntimeContext();
  const { repoPath } = await resolveRepoPath(runtime, options.repo);
  const hasRepo = await fileExists(path.join(repoPath, 'harness.yaml'));
  const registry = await loadAdapterRegistry(hasRepo ? repoPath : undefined);

  console.log('');
  console.log(pc.bold('Available Coding Agent Adapters:'));
  console.log('');

  for (const adapter of registry.adapters.values()) {
    const det = await adapter.detect(runtime);
    const status = det.installed ? pc.green('DETECTED') : pc.dim('absent  ');
    const caps = Object.entries(adapter.capabilities)
      .filter(([, v]) => v)
      .map(([k]) => k)
      .join(', ');
    console.log(
      `  [${status}] ${pc.bold(adapter.id.padEnd(16))} ${adapter.displayName.padEnd(36)} ${pc.cyan(adapter.source.padEnd(16))}`,
    );
    console.log(`             ${pc.dim(`capabilities: ${caps}`)}`);
  }

  if (registry.warnings.length > 0) {
    console.log('');
    console.log(pc.yellow('Adapter warnings:'));
    for (const w of registry.warnings) {
      console.log(`  - ${w.file}: ${w.message}`);
    }
  }
  console.log('');
}

export async function adapterNewCommand(options: AdapterNewOptions): Promise<void> {
  const runtime = options.runtime ?? createRuntimeContext();
  const { repoPath } = await resolveRepoPath(runtime, options.repo);
  if (!(await fileExists(path.join(repoPath, 'harness.yaml')))) {
    throw new Error(`No SSOT repository found at ${repoPath}. Run \`harnessctl init\` first.`);
  }

  const id = options.id.toLowerCase().replace(/[^a-z0-9-]+/g, '-');
  let kind: 'yaml' | 'plugin' = options.type ?? 'yaml';
  let displayName = id
    .split('-')
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
    .join(' ');
  let rootDir = `~/.${id}`;

  if (isInteractiveTty() && !options.type) {
    kind = unwrapPrompt(
      await p.select({
        message: `Choose adapter format for '${id}':`,
        options: [
          {
            value: 'yaml',
            label: 'Declarative YAML Spec (.adapter.yaml) — recommended, zero code',
          },
          {
            value: 'plugin',
            label: 'JavaScript ESM Plugin (.adapter.mjs) — full programmatic control',
          },
        ],
      }),
    );

    displayName = unwrapPrompt(
      await p.text({
        message: 'Display name for the agent:',
        initialValue: displayName,
      }),
    );

    rootDir = unwrapPrompt(
      await p.text({
        message: 'Global config directory for this agent:',
        initialValue: rootDir,
      }),
    );
  }

  const adaptersDir = path.join(repoPath, 'adapters');
  await ensureDir(adaptersDir);

  if (kind === 'yaml') {
    const filePath = path.join(adaptersDir, `${id}.adapter.yaml`);
    const spec = {
      id,
      displayName,
      detect: {
        paths: [rootDir],
      },
      capabilities: {
        rules: true,
        skills: true,
        commands: false,
        subagents: false,
        mcp: true,
        hooks: false,
        overrides: true,
      },
      targets: {
        rules: {
          mode: 'single-file',
          path: `${rootDir}/AGENTS.md`,
          onlyAlwaysOn: true,
        },
        skills: {
          mode: 'directory-copy',
          path: `${rootDir}/skills/{{name}}`,
          requireFrontmatter: ['name', 'description'],
        },
        mcp: {
          path: `${rootDir}/mcp.json`,
          format: 'json',
          rootKey: 'mcpServers',
          includeTypeField: false,
          httpUrlKey: 'url',
          headersKey: 'headers',
          windowsCommandWrapper: {
            enabled: true,
            commands: ['npx', 'pnpm', 'npm'],
          },
        },
        overrides: {
          path: `${rootDir}/settings.json`,
          format: 'json',
        },
      },
    };
    await fs.writeFile(filePath, YAML.stringify(spec), 'utf8');
    console.log(pc.green(`Created declarative adapter: ${filePath}`));
  } else {
    const filePath = path.join(adaptersDir, `${id}.adapter.mjs`);
    const template = `import path from 'node:path';

/** @type {import('@lvh1012/harnessctl').AgentAdapter} */
export default {
  id: ${JSON.stringify(id)},
  displayName: ${JSON.stringify(displayName)},
  source: 'plugin-js',
  capabilities: {
    rules: true,
    skills: false,
    commands: false,
    subagents: false,
    mcp: true,
    hooks: false,
    overrides: false,
  },

  async detect(ctx) {
    const target = path.join(ctx.homeDir, ${JSON.stringify(rootDir.replace(/^~[\\/]/, ''))});
    return { installed: false, detectedPaths: [target] };
  },

  async compile(ir, ctx) {
    const operations = [];
    const diagnostics = [];
    const baseDir = path.join(ctx.runtime.homeDir, ${JSON.stringify(rootDir.replace(/^~[\\/]/, ''))});

    const combinedRules = ir.rules
      .filter((r) => r.enabled && r.trigger === 'always_on')
      .map((r) => r.content)
      .join('\\n\\n---\\n\\n');

    if (combinedRules) {
      operations.push({
        kind: 'write-file',
        adapterId: ${JSON.stringify(id)},
        targetPath: path.join(baseDir, 'INSTRUCTIONS.md'),
        content: combinedRules + '\\n',
        managedId: '${id}:rules',
      });
    }

    return { adapterId: ${JSON.stringify(id)}, operations, diagnostics };
  },
};
`;
    await fs.writeFile(filePath, template, 'utf8');
    console.log(pc.green(`Created JS plugin adapter: ${filePath}`));
  }

  console.log(pc.dim(`Add '${id}' to the \`targets:\` list in harness.yaml to enable it.`));
}
