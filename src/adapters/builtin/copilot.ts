import fs from 'node:fs/promises';
import path from 'node:path';
import matter from 'gray-matter';
import type {
  AgentAdapter,
  CompatibilityDiagnostic,
  CompileContext,
  CompileOutput,
  FileOperation,
  ImportContext,
  ImportedFragments,
} from '../../types/adapter';
import type { CanonicalHarness } from '../../types/canonical';
import type { RuntimeContext } from '../../types/os';
import { expandHome, fileExists, isDirectory } from '../../core/paths';
import { toJsonPointer } from '../../core/smart-merge';
import {
  createEmptyFragments,
  detectPathsExist,
  ensureSkillFrontmatter,
  filterByTargetAndOs,
  flattenOverridesToManagedPaths,
  joinRulesMarkdown,
  normalizeImportedMcpServer,
  readJsonSafe,
  readMarkdownRulesFromDir,
  readSkillsFromDir,
  renderMarkdownWithFrontmatter,
  wrapWindowsStdioCommand,
} from '../helpers';

const ADAPTER_ID = 'copilot';

export const copilotAdapter: AgentAdapter = {
  id: ADAPTER_ID,
  displayName: 'GitHub Copilot CLI (~/.copilot)',
  source: 'builtin',
  capabilities: {
    rules: true,
    skills: true,
    commands: false,
    subagents: true,
    mcp: true,
    hooks: false,
    overrides: true,
  },

  async detect(ctx: RuntimeContext) {
    return detectPathsExist(['~/.copilot'], ctx.homeDir);
  },

  async compile(ir: CanonicalHarness, ctx: CompileContext): Promise<CompileOutput> {
    const operations: FileOperation[] = [];
    const diagnostics: CompatibilityDiagnostic[] = [];
    const { homeDir, platform } = ctx.runtime;

    const copilotDir = expandHome('~/.copilot', homeDir);

    // 1. Rules: always_on -> copilot-instructions.md; glob/scoped -> instructions/<id>.instructions.md
    const rules = filterByTargetAndOs(ir.rules, ADAPTER_ID, platform).filter((r) => r.enabled);
    const alwaysOn = rules.filter((r) => r.trigger === 'always_on');
    const scoped = rules.filter((r) => r.trigger !== 'always_on');

    const combined = joinRulesMarkdown(alwaysOn, ir.manifest.options.defaultRuleJoinSeparator);
    if (combined) {
      operations.push({
        kind: 'write-file',
        adapterId: ADAPTER_ID,
        targetPath: path.join(copilotDir, 'copilot-instructions.md'),
        content: combined,
        managedId: `${ADAPTER_ID}:rules:copilot-instructions.md`,
      });
    }

    for (const rule of scoped) {
      const fm: Record<string, unknown> = {};
      if (rule.globs.length > 0) fm.applyTo = rule.globs.join(',');
      if (rule.description) fm.description = rule.description;
      operations.push({
        kind: 'write-file',
        adapterId: ADAPTER_ID,
        targetPath: path.join(copilotDir, 'instructions', `${rule.id}.instructions.md`),
        content: renderMarkdownWithFrontmatter(fm, rule.content),
        managedId: `${ADAPTER_ID}:instruction:${rule.id}`,
      });
    }

    // 2. Skills -> ~/.copilot/skills/<name>/
    const skills = filterByTargetAndOs(ir.skills, ADAPTER_ID, platform);
    for (const skill of skills) {
      operations.push({
        kind: 'copy-dir',
        adapterId: ADAPTER_ID,
        sourceDir: skill.dirPath,
        targetDir: path.join(copilotDir, 'skills', skill.name),
        managedId: `${ADAPTER_ID}:skill:${skill.name}`,
        fileOverrides: {
          'SKILL.md': ensureSkillFrontmatter(skill),
        },
      });
    }

    // 3. Commands -> unsupported globally
    const commands = filterByTargetAndOs(ir.commands, ADAPTER_ID, platform);
    if (commands.length > 0) {
      diagnostics.push({
        adapterId: ADAPTER_ID,
        severity: 'skipped',
        feature: 'commands',
        message: `GitHub Copilot CLI does not define standalone slash command files globally (${commands.length} skipped).`,
      });
    }

    // 4. Subagents -> ~/.copilot/agents/<name>.md
    const subagents = filterByTargetAndOs(ir.subagents, ADAPTER_ID, platform);
    for (const sub of subagents) {
      operations.push({
        kind: 'write-file',
        adapterId: ADAPTER_ID,
        targetPath: path.join(copilotDir, 'agents', `${sub.name}.md`),
        content: renderMarkdownWithFrontmatter(
          {
            name: sub.name,
            description: sub.description,
            ...(sub.model ? { model: sub.model } : {}),
          },
          sub.systemPrompt,
        ),
        managedId: `${ADAPTER_ID}:agent:${sub.name}`,
      });
    }

    // 5. MCP -> ~/.copilot/mcp-config.json (Smart Merge JSON with explicit type)
    const mcpManagedPaths: Record<string, unknown> = {};
    for (const [name, rawSrv] of Object.entries(ir.mcp)) {
      if (rawSrv.disabled) continue;
      if (filterByTargetAndOs([rawSrv], ADAPTER_ID, platform).length === 0) continue;
      const srv = ctx.resolveValue(rawSrv);

      if (srv.transport === 'stdio' && srv.command) {
        const wrapped = wrapWindowsStdioCommand(
          srv.command,
          srv.args,
          ir.manifest.options.windowsWrapNpx,
          platform,
        );
        mcpManagedPaths[toJsonPointer(['mcpServers', name])] = {
          type: 'stdio',
          command: wrapped.command,
          ...(wrapped.args.length > 0 ? { args: wrapped.args } : {}),
          ...(Object.keys(srv.env).length > 0 ? { env: srv.env } : {}),
          ...(srv.cwd ? { cwd: expandHome(srv.cwd, homeDir) } : {}),
        };
      } else if (srv.url) {
        const headers: Record<string, string> = { ...srv.headers };
        if (srv.bearerTokenSecret && !headers.Authorization) {
          headers.Authorization = `Bearer ${ctx.resolveString(`\${secret:${srv.bearerTokenSecret}}`)}`;
        }
        mcpManagedPaths[toJsonPointer(['mcpServers', name])] = {
          type: srv.transport === 'sse' ? 'sse' : 'http',
          url: srv.url,
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
        };
      }
    }

    if (Object.keys(mcpManagedPaths).length > 0) {
      operations.push({
        kind: 'merge-structured',
        adapterId: ADAPTER_ID,
        targetPath: path.join(copilotDir, 'mcp-config.json'),
        format: 'json',
        managedPaths: mcpManagedPaths,
        managedId: `${ADAPTER_ID}:mcp`,
      });
    }

    // 6. Hooks -> skipped
    const hooks = filterByTargetAndOs(ir.hooks, ADAPTER_ID, platform).filter((h) => h.enabled);
    if (hooks.length > 0) {
      diagnostics.push({
        adapterId: ADAPTER_ID,
        severity: 'skipped',
        feature: 'hooks',
        message: `GitHub Copilot CLI adapter does not currently map lifecycle hooks (${hooks.length} skipped).`,
      });
    }

    // 7. Overrides -> ~/.copilot/settings.json (JSONC comment-preserving Smart Merge)
    const rawOverrides = ir.overrides[ADAPTER_ID];
    if (rawOverrides && Object.keys(rawOverrides).length > 0) {
      operations.push({
        kind: 'merge-structured',
        adapterId: ADAPTER_ID,
        targetPath: path.join(copilotDir, 'settings.json'),
        format: 'jsonc',
        managedPaths: flattenOverridesToManagedPaths(ctx.resolveValue(rawOverrides)),
        managedId: `${ADAPTER_ID}:settings`,
      });
    }

    return { adapterId: ADAPTER_ID, operations, diagnostics };
  },

  async importExisting(ctx: ImportContext): Promise<ImportedFragments> {
    const fragments = createEmptyFragments(ADAPTER_ID);
    const copilotDir = expandHome('~/.copilot', ctx.runtime.homeDir);

    const instructionsMd = path.join(copilotDir, 'copilot-instructions.md');
    if (await fileExists(instructionsMd)) {
      const content = (await fs.readFile(instructionsMd, 'utf8')).trim();
      if (content) {
        fragments.rules.push({
          id: 'copilot-core',
          title: 'Imported copilot-instructions.md',
          trigger: 'always_on',
          content,
        });
      }
    }

    fragments.rules.push(
      ...(await readMarkdownRulesFromDir(path.join(copilotDir, 'instructions'), 'copilot')),
    );
    fragments.skills.push(...(await readSkillsFromDir(path.join(copilotDir, 'skills'))));

    const agentsDir = path.join(copilotDir, 'agents');
    if (await isDirectory(agentsDir)) {
      const entries = (await fs.readdir(agentsDir, { withFileTypes: true })).filter(
        (e) => e.isFile() && e.name.endsWith('.md'),
      );
      for (const entry of entries) {
        const raw = await fs.readFile(path.join(agentsDir, entry.name), 'utf8');
        const parsed = matter(raw);
        const fm = parsed.data as Record<string, unknown>;
        const name = typeof fm.name === 'string' ? fm.name : entry.name.replace(/\.md$/i, '');
        fragments.subagents.push({
          name,
          description: typeof fm.description === 'string' ? fm.description : `Copilot agent ${name}`,
          tools: ['all'],
          model: typeof fm.model === 'string' ? fm.model : undefined,
          systemPrompt: parsed.content.trim(),
        });
      }
    }

    const mcpJson = await readJsonSafe(path.join(copilotDir, 'mcp-config.json'));
    if (mcpJson?.mcpServers && typeof mcpJson.mcpServers === 'object') {
      for (const [name, raw] of Object.entries(mcpJson.mcpServers as Record<string, unknown>)) {
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          const normalized = normalizeImportedMcpServer(raw as Record<string, unknown>);
          if (normalized) fragments.mcp[name] = normalized;
        }
      }
    }

    return fragments;
  },
};
