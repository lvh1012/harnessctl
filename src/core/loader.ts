import fs from 'node:fs/promises';
import path from 'node:path';
import matter from 'gray-matter';
import YAML from 'yaml';
import {
  CommandFrontmatterSchema,
  DEFAULT_BUILTIN_TARGETS,
  HarnessManifestSchema,
  HooksCatalogSchema,
  McpCatalogSchema,
  RuleFrontmatterSchema,
  SecretsCatalogSchema,
  SubagentFrontmatterSchema,
  ToolsCatalogSchema,
  type CanonicalHarness,
  type CommandItem,
  type RuleItem,
  type SkillItem,
  type SubagentItem,
  type ToolSpec,
} from '../types/canonical';
import { ensureDir, fileExists, isDirectory, walkFilesRecursive } from './paths';

export interface ValidationIssue {
  file: string;
  message: string;
}

export interface LoadResult {
  harness: CanonicalHarness;
  issues: ValidationIssue[];
}

async function readYamlFile(filePath: string): Promise<unknown> {
  const raw = await fs.readFile(filePath, 'utf8');
  return YAML.parse(raw) ?? {};
}

function normalizeGlobs(input: string | string[] | undefined): string[] {
  if (!input) return [];
  if (Array.isArray(input)) {
    return input.map((g) => g.trim()).filter(Boolean);
  }
  return input
    .split(',')
    .map((g) => g.trim())
    .filter(Boolean);
}

function deriveRuleTitle(id: string, content: string, explicit?: string): string {
  if (explicit) return explicit;
  const heading = content.match(/^#\s+(.+)$/m);
  if (heading && heading[1]) return heading[1].trim();
  return id;
}

function deriveDescription(content: string, fallback: string): string {
  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  return lines[0]?.slice(0, 200) ?? fallback;
}

export async function loadCanonicalHarness(repoPath: string): Promise<LoadResult> {
  const issues: ValidationIssue[] = [];

  // 1. harness.yaml
  const manifestPath = path.join(repoPath, 'harness.yaml');
  let manifest = HarnessManifestSchema.parse({});
  if (await fileExists(manifestPath)) {
    try {
      const parsed = HarnessManifestSchema.safeParse(await readYamlFile(manifestPath));
      if (parsed.success) {
        manifest = parsed.data;
      } else {
        for (const err of parsed.error.issues) {
          issues.push({
            file: 'harness.yaml',
            message: `${err.path.join('.')}: ${err.message}`,
          });
        }
      }
    } catch (err) {
      issues.push({
        file: 'harness.yaml',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  } else {
    issues.push({ file: 'harness.yaml', message: 'Missing harness.yaml manifest.' });
  }

  // 2. mcp.yaml
  let mcp: CanonicalHarness['mcp'] = {};
  const mcpPath = path.join(repoPath, 'mcp.yaml');
  if (await fileExists(mcpPath)) {
    try {
      const parsed = McpCatalogSchema.safeParse(await readYamlFile(mcpPath));
      if (parsed.success) {
        mcp = parsed.data.servers;
      } else {
        for (const err of parsed.error.issues) {
          issues.push({ file: 'mcp.yaml', message: `${err.path.join('.')}: ${err.message}` });
        }
      }
    } catch (err) {
      issues.push({
        file: 'mcp.yaml',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 3. hooks.yaml
  let hooks: CanonicalHarness['hooks'] = [];
  const hooksPath = path.join(repoPath, 'hooks.yaml');
  if (await fileExists(hooksPath)) {
    try {
      const parsed = HooksCatalogSchema.safeParse(await readYamlFile(hooksPath));
      if (parsed.success) {
        hooks = parsed.data.hooks;
      } else {
        for (const err of parsed.error.issues) {
          issues.push({ file: 'hooks.yaml', message: `${err.path.join('.')}: ${err.message}` });
        }
      }
    } catch (err) {
      issues.push({
        file: 'hooks.yaml',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 4. tools.yaml
  let tools: ToolSpec[] = [];
  const toolsPath = path.join(repoPath, 'tools.yaml');
  if (await fileExists(toolsPath)) {
    try {
      const parsed = ToolsCatalogSchema.safeParse(await readYamlFile(toolsPath));
      if (parsed.success) {
        tools = parsed.data.tools;
      } else {
        for (const err of parsed.error.issues) {
          issues.push({ file: 'tools.yaml', message: `${err.path.join('.')}: ${err.message}` });
        }
      }
    } catch (err) {
      issues.push({
        file: 'tools.yaml',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 5. secrets.yaml
  let secrets: CanonicalHarness['secrets'] = [];
  const secretsPath = path.join(repoPath, 'secrets.yaml');
  if (await fileExists(secretsPath)) {
    try {
      const parsed = SecretsCatalogSchema.safeParse(await readYamlFile(secretsPath));
      if (parsed.success) {
        secrets = parsed.data.secrets;
      } else {
        for (const err of parsed.error.issues) {
          issues.push({
            file: 'secrets.yaml',
            message: `${err.path.join('.')}: ${err.message}`,
          });
        }
      }
    } catch (err) {
      issues.push({
        file: 'secrets.yaml',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 6. rules/*.md
  const rules: RuleItem[] = [];
  const rulesDir = path.join(repoPath, 'rules');
  if (await isDirectory(rulesDir)) {
    const entries = (await fs.readdir(rulesDir, { withFileTypes: true }))
      .filter((e) => e.isFile() && e.name.endsWith('.md'))
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const fullPath = path.join(rulesDir, entry.name);
      const raw = await fs.readFile(fullPath, 'utf8');
      const parsedMd = matter(raw);
      const fm = RuleFrontmatterSchema.safeParse(parsedMd.data);
      if (!fm.success) {
        for (const err of fm.error.issues) {
          issues.push({
            file: `rules/${entry.name}`,
            message: `${err.path.join('.')}: ${err.message}`,
          });
        }
        continue;
      }
      const id = entry.name.replace(/\.md$/i, '');
      const content = parsedMd.content.trim();
      rules.push({
        id,
        fileName: entry.name,
        sourcePath: fullPath,
        title: deriveRuleTitle(id, content, fm.data.title),
        description: fm.data.description,
        trigger: fm.data.trigger,
        globs: normalizeGlobs(fm.data.globs),
        order: fm.data.order,
        targets: fm.data.targets,
        enabled: fm.data.enabled,
        content,
      });
    }
    rules.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  }

  // 7. skills/<name>/SKILL.md
  const skills: SkillItem[] = [];
  const skillsDir = path.join(repoPath, 'skills');
  if (await isDirectory(skillsDir)) {
    const entries = (await fs.readdir(skillsDir, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const dirPath = path.join(skillsDir, entry.name);
      const skillMdPath = path.join(dirPath, 'SKILL.md');
      if (!(await fileExists(skillMdPath))) {
        issues.push({
          file: `skills/${entry.name}`,
          message: 'Skill directory is missing SKILL.md',
        });
        continue;
      }
      const skillMdContent = await fs.readFile(skillMdPath, 'utf8');
      const parsedMd = matter(skillMdContent);
      const fm = parsedMd.data as Record<string, unknown>;
      const name = typeof fm.name === 'string' && fm.name.trim() ? fm.name.trim() : entry.name;
      const description =
        typeof fm.description === 'string' && fm.description.trim()
          ? fm.description.trim()
          : deriveDescription(parsedMd.content, `Skill ${name}`);
      const targets = Array.isArray(fm.targets)
        ? fm.targets.filter((t): t is string => typeof t === 'string')
        : undefined;

      const allFiles = await walkFilesRecursive(dirPath);
      const extraFiles = allFiles
        .map((f) => path.relative(dirPath, f).replace(/\\/g, '/'))
        .filter((rel) => rel !== 'SKILL.md');

      skills.push({
        name: entry.name,
        description,
        dirPath,
        skillMdPath,
        skillMdContent,
        body: parsedMd.content.trim(),
        frontmatter: fm,
        extraFiles,
        targets,
      });
    }
  }

  // 8. commands/*.md
  const commands: CommandItem[] = [];
  const commandsDir = path.join(repoPath, 'commands');
  if (await isDirectory(commandsDir)) {
    const entries = (await fs.readdir(commandsDir, { withFileTypes: true }))
      .filter((e) => e.isFile() && e.name.endsWith('.md'))
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const fullPath = path.join(commandsDir, entry.name);
      const raw = await fs.readFile(fullPath, 'utf8');
      const parsedMd = matter(raw);
      const fm = CommandFrontmatterSchema.safeParse(parsedMd.data);
      if (!fm.success) {
        for (const err of fm.error.issues) {
          issues.push({
            file: `commands/${entry.name}`,
            message: `${err.path.join('.')}: ${err.message}`,
          });
        }
        continue;
      }
      const name = fm.data.name ?? entry.name.replace(/\.md$/i, '');
      const body = parsedMd.content.trim();
      commands.push({
        name,
        description: fm.data.description || deriveDescription(body, `Command ${name}`),
        argumentHint: fm.data.argumentHint,
        body,
        sourcePath: fullPath,
        targets: fm.data.targets,
      });
    }
  }

  // 9. subagents/*.md
  const subagents: SubagentItem[] = [];
  const subagentsDir = path.join(repoPath, 'subagents');
  if (await isDirectory(subagentsDir)) {
    const entries = (await fs.readdir(subagentsDir, { withFileTypes: true }))
      .filter((e) => e.isFile() && e.name.endsWith('.md'))
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const fullPath = path.join(subagentsDir, entry.name);
      const raw = await fs.readFile(fullPath, 'utf8');
      const parsedMd = matter(raw);
      const fm = SubagentFrontmatterSchema.safeParse(parsedMd.data);
      if (!fm.success) {
        for (const err of fm.error.issues) {
          issues.push({
            file: `subagents/${entry.name}`,
            message: `${err.path.join('.')}: ${err.message}`,
          });
        }
        continue;
      }
      const name = fm.data.name ?? entry.name.replace(/\.md$/i, '');
      const systemPrompt = parsedMd.content.trim();
      subagents.push({
        name,
        description: fm.data.description || deriveDescription(systemPrompt, `Subagent ${name}`),
        tools: fm.data.tools,
        model: fm.data.model,
        systemPrompt,
        sourcePath: fullPath,
        targets: fm.data.targets,
      });
    }
  }

  // 10. overrides/*.yaml
  const overrides: Record<string, Record<string, unknown>> = {};
  const overridesDir = path.join(repoPath, 'overrides');
  if (await isDirectory(overridesDir)) {
    const entries = (await fs.readdir(overridesDir, { withFileTypes: true }))
      .filter((e) => e.isFile() && /\.(ya?ml|json)$/i.test(e.name))
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const agentId = entry.name.replace(/\.(ya?ml|json)$/i, '');
      const fullPath = path.join(overridesDir, entry.name);
      try {
        const parsed = await readYamlFile(fullPath);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          overrides[agentId] = parsed as Record<string, unknown>;
        } else {
          issues.push({
            file: `overrides/${entry.name}`,
            message: 'Override file must be a YAML/JSON object.',
          });
        }
      } catch (err) {
        issues.push({
          file: `overrides/${entry.name}`,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return {
    harness: {
      repoPath,
      manifest,
      rules,
      skills,
      commands,
      subagents,
      mcp,
      hooks,
      tools,
      secrets,
      overrides,
    },
    issues,
  };
}

export const DEFAULT_TOOLS_CATALOG: ToolSpec[] = [
  {
    id: 'git',
    name: 'Git',
    category: 'runtime',
    required: true,
    description: 'Version control for harness SSOT sync',
    verify: { command: 'git --version' },
    install: {
      windows: { manager: 'winget', package: 'Git.Git' },
      macos: { manager: 'brew', package: 'git' },
      linux: { manager: 'apt', package: 'git' },
    },
  },
  {
    id: 'node',
    name: 'Node.js LTS',
    category: 'runtime',
    required: true,
    description: 'JavaScript runtime for coding agents and npx MCP servers',
    verify: { command: 'node --version', minVersion: '24.7.0' },
    install: {
      windows: { manager: 'winget', package: 'OpenJS.NodeJS.LTS' },
      macos: { manager: 'brew', package: 'node' },
      linux: { manager: 'script', command: 'curl -fsSL https://fnm.vercel.app/install | bash' },
    },
  },
  {
    id: 'uv',
    name: 'uv (Python & MCP runner)',
    category: 'mcp-runtime',
    required: false,
    description: 'Fast Python package and uvx MCP server runner',
    verify: { command: 'uv --version' },
    install: {
      windows: { manager: 'winget', package: 'astral-sh.uv' },
      macos: { manager: 'brew', package: 'uv' },
      linux: { manager: 'script', command: 'curl -LsSf https://astral.sh/uv/install.sh | sh' },
    },
  },
  {
    id: 'gh',
    name: 'GitHub CLI',
    category: 'cli',
    required: false,
    description: 'GitHub CLI for repository workflows and Copilot auth',
    verify: { command: 'gh --version' },
    install: {
      windows: { manager: 'winget', package: 'GitHub.cli' },
      macos: { manager: 'brew', package: 'gh' },
      linux: { manager: 'apt', package: 'gh' },
    },
  },
  {
    id: 'claude-code',
    name: 'Claude Code CLI',
    category: 'agent',
    required: false,
    description: 'Anthropic Claude Code coding agent CLI',
    verify: { command: 'claude --version' },
    install: {
      all: { manager: 'npm', package: '@anthropic-ai/claude-code' },
    },
  },
  {
    id: 'codex',
    name: 'OpenAI Codex CLI',
    category: 'agent',
    required: false,
    description: 'OpenAI Codex coding agent CLI',
    verify: { command: 'codex --version' },
    install: {
      all: { manager: 'npm', package: '@openai/codex' },
    },
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    category: 'agent',
    required: false,
    description: 'Google Gemini CLI coding agent',
    verify: { command: 'gemini --version' },
    install: {
      all: { manager: 'npm', package: '@google/gemini-cli' },
    },
  },
];

export async function scaffoldSsotRepo(
  repoPath: string,
  options?: { name?: string; targets?: string[] },
): Promise<void> {
  await ensureDir(repoPath);
  for (const dir of ['rules', 'skills', 'commands', 'subagents', 'overrides', 'adapters', 'bootstrap']) {
    await ensureDir(path.join(repoPath, dir));
  }

  const manifest = {
    schemaVersion: 1,
    name: options?.name ?? 'my-agent-harness',
    description: 'Single Source of Truth for my AI coding agent harness',
    targets: options?.targets ?? [...DEFAULT_BUILTIN_TARGETS],
    options: {
      antigravityCompileCommandsToSkills: true,
      windowsWrapNpx: true,
      defaultRuleJoinSeparator: '\n\n---\n\n',
    },
  };

  const writeIfMissing = async (rel: string, content: string): Promise<void> => {
    const full = path.join(repoPath, rel);
    if (!(await fileExists(full))) {
      await fs.writeFile(full, content, 'utf8');
    }
  };

  await writeIfMissing('harness.yaml', YAML.stringify(manifest));
  await writeIfMissing('tools.yaml', YAML.stringify({ tools: DEFAULT_TOOLS_CATALOG }));
  await writeIfMissing(
    'secrets.yaml',
    YAML.stringify({
      secrets: [
        {
          key: 'GITHUB_TOKEN',
          description: 'Personal access token for GitHub MCP server (optional)',
          required: false,
          url: 'https://github.com/settings/tokens',
        },
      ],
    }),
  );
  await writeIfMissing('mcp.yaml', YAML.stringify({ servers: {} }));
  await writeIfMissing('hooks.yaml', YAML.stringify({ hooks: [] }));
  await writeIfMissing(
    'rules/00-core.md',
    `---\ntitle: Core Agent Guidelines\ntrigger: always_on\norder: 0\n---\n\n# Core Agent Guidelines\n\n- Prefer small, focused, well-tested changes.\n- Verify builds and tests before claiming a task is complete.\n- Never commit plaintext secrets, API keys, or credentials.\n`,
  );
  await writeIfMissing(
    '.gitignore',
    `# Never commit local plaintext secrets or backups\n.env\n*.env\nsecrets.env\n.DS_Store\nThumbs.db\n`,
  );
}
