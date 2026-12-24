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
import type { AbstractTool, CanonicalHarness, HookSpec } from '../../types/canonical';
import type { RuntimeContext } from '../../types/os';
import { expandHome, isDirectory } from '../../core/paths';
import { toJsonPointer } from '../../core/smart-merge';
import {
  convertCommandArgsPlaceholder,
  createEmptyFragments,
  detectPathsExist,
  ensureSkillFrontmatter,
  filterByTargetAndOs,
  flattenOverridesToManagedPaths,
  mapAbstractHookMatcher,
  mapAbstractToolsForAntigravity,
  normalizeImportedMcpServer,
  readJsonSafe,
  readMarkdownRulesFromDir,
  readSkillsFromDir,
  renderMarkdownWithFrontmatter,
  wrapWindowsStdioCommand,
} from '../helpers';

const ADAPTER_ID = 'antigravity';
const ANTIGRAVITY_RULE_MAX_BYTES = 24_000;

function reverseMapAntigravityTools(rawTools: unknown): AbstractTool[] {
  const list = Array.isArray(rawTools) ? rawTools.map(String) : [];
  if (list.length === 0) return ['all'];
  const out = new Set<AbstractTool>();
  for (const t of list) {
    if (t === 'read_file') out.add('read');
    else if (t === 'edit_file') out.add('edit');
    else if (t === 'write_file') out.add('write');
    else if (t === 'run_command' || t === 'manage_task') out.add('shell');
    else if (t === 'search_web') out.add('search_web');
  }
  return out.size > 0 ? [...out] : ['all'];
}

export const antigravityAdapter: AgentAdapter = {
  id: ADAPTER_ID,
  displayName: 'Antigravity (~/.gemini/config)',
  source: 'builtin',
  capabilities: {
    rules: true,
    skills: true,
    commands: true,
    subagents: true,
    mcp: true,
    hooks: true,
    overrides: true,
  },

  async detect(ctx: RuntimeContext) {
    return detectPathsExist(['~/.gemini/config', '~/.gemini/antigravity'], ctx.homeDir);
  },

  async compile(ir: CanonicalHarness, ctx: CompileContext): Promise<CompileOutput> {
    const operations: FileOperation[] = [];
    const diagnostics: CompatibilityDiagnostic[] = [];
    const { homeDir, platform } = ctx.runtime;

    const agyConfigDir = expandHome('~/.gemini/config', homeDir);

    // 1. Rules -> ~/.gemini/config/rules/<id>.md (with Antigravity trigger frontmatter & 24 KB guard)
    const rules = filterByTargetAndOs(ir.rules, ADAPTER_ID, platform).filter((r) => r.enabled);
    for (const rule of rules) {
      const fm: Record<string, unknown> = {
        trigger: rule.trigger,
      };
      if (rule.description) fm.description = rule.description;
      if (rule.trigger === 'glob' && rule.globs.length > 0) {
        fm.globs = rule.globs.join(', ');
      }
      const rendered = renderMarkdownWithFrontmatter(fm, rule.content);
      const byteSize = Buffer.byteLength(rendered, 'utf8');
      if (byteSize > ANTIGRAVITY_RULE_MAX_BYTES) {
        diagnostics.push({
          adapterId: ADAPTER_ID,
          severity: 'warning',
          feature: 'rules',
          itemName: rule.id,
          message: `Rule '${rule.id}' is ${byteSize} bytes (exceeds Antigravity's 24,000-byte per-file cap and may be truncated).`,
        });
      }
      operations.push({
        kind: 'write-file',
        adapterId: ADAPTER_ID,
        targetPath: path.join(agyConfigDir, 'rules', `${rule.id}.md`),
        content: rendered,
        managedId: `${ADAPTER_ID}:rule:${rule.id}`,
      });
    }

    // 2. Skills -> ~/.gemini/config/skills/<name>/SKILL.md (must have name & description)
    const skills = filterByTargetAndOs(ir.skills, ADAPTER_ID, platform);
    for (const skill of skills) {
      operations.push({
        kind: 'copy-dir',
        adapterId: ADAPTER_ID,
        sourceDir: skill.dirPath,
        targetDir: path.join(agyConfigDir, 'skills', skill.name),
        managedId: `${ADAPTER_ID}:skill:${skill.name}`,
        fileOverrides: {
          'SKILL.md': ensureSkillFrontmatter(skill),
        },
      });
    }

    // 3. Commands -> optionally compile to skills/cmd-<name>/SKILL.md (Antigravity modern skills model)
    const commands = filterByTargetAndOs(ir.commands, ADAPTER_ID, platform);
    if (commands.length > 0) {
      if (ir.manifest.options.antigravityCompileCommandsToSkills) {
        for (const cmd of commands) {
          const skillName = `cmd-${cmd.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-')}`;
          const body = convertCommandArgsPlaceholder(cmd.body, 'skill');
          const content = renderMarkdownWithFrontmatter(
            {
              name: skillName,
              description: cmd.description || `Workflow command ${cmd.name}`,
            },
            body,
          );
          operations.push({
            kind: 'write-file',
            adapterId: ADAPTER_ID,
            targetPath: path.join(agyConfigDir, 'skills', skillName, 'SKILL.md'),
            content,
            managedId: `${ADAPTER_ID}:command-skill:${cmd.name}`,
          });
          diagnostics.push({
            adapterId: ADAPTER_ID,
            severity: 'info',
            feature: 'commands',
            itemName: cmd.name,
            message: `Compiled slash command '${cmd.name}' to Antigravity skill '${skillName}'.`,
          });
        }
      } else {
        diagnostics.push({
          adapterId: ADAPTER_ID,
          severity: 'skipped',
          feature: 'commands',
          message: `Skipped ${commands.length} command(s) because options.antigravityCompileCommandsToSkills is false.`,
        });
      }
    }

    // 4. Subagents -> ~/.gemini/config/agents/<name>.md
    const subagents = filterByTargetAndOs(ir.subagents, ADAPTER_ID, platform);
    for (const sub of subagents) {
      const agyTools = mapAbstractToolsForAntigravity(sub.tools);
      const rendered = renderMarkdownWithFrontmatter(
        {
          name: sub.name,
          description: sub.description || `Subagent ${sub.name}`,
          subagent: true,
          mainAgent: false,
          tools: agyTools,
        },
        sub.systemPrompt,
      );
      operations.push({
        kind: 'write-file',
        adapterId: ADAPTER_ID,
        targetPath: path.join(agyConfigDir, 'agents', `${sub.name}.md`),
        content: rendered,
        managedId: `${ADAPTER_ID}:subagent:${sub.name}`,
      });
    }

    // 5. MCP -> ~/.gemini/config/mcp_config.json (strict Antigravity schema; warn & skip legacy SSE)
    const mcpManagedPaths: Record<string, unknown> = {};
    for (const [name, rawSrv] of Object.entries(ir.mcp)) {
      if (rawSrv.disabled) continue;
      if (filterByTargetAndOs([rawSrv], ADAPTER_ID, platform).length === 0) continue;
      const srv = ctx.resolveValue(rawSrv);

      if (srv.transport === 'sse' || (srv.url && srv.url.endsWith('/sse'))) {
        diagnostics.push({
          adapterId: ADAPTER_ID,
          severity: 'warning',
          feature: 'mcp',
          itemName: name,
          message: `Skipped MCP server '${name}': Antigravity does not support legacy SSE transport (use Streamable HTTP /mcp or bridge via \`npx -y mcp-remote <url>\`).`,
        });
        continue;
      }

      if (srv.transport === 'stdio' && srv.command) {
        const wrapped = wrapWindowsStdioCommand(
          srv.command,
          srv.args,
          ir.manifest.options.windowsWrapNpx,
          platform,
        );
        const entry: Record<string, unknown> = {
          command: wrapped.command,
        };
        if (wrapped.args.length > 0) entry.args = wrapped.args;
        if (Object.keys(srv.env).length > 0) entry.env = srv.env;
        if (srv.cwd) entry.cwd = expandHome(srv.cwd, homeDir);
        mcpManagedPaths[toJsonPointer(['mcpServers', name])] = entry;
      } else if (srv.url) {
        const headers: Record<string, string> = { ...srv.headers };
        if (srv.bearerTokenSecret && !headers.Authorization) {
          headers.Authorization = `Bearer ${ctx.resolveString(`\${secret:${srv.bearerTokenSecret}}`)}`;
        }
        const entry: Record<string, unknown> = {
          url: srv.url,
        };
        if (Object.keys(headers).length > 0) entry.headers = headers;
        mcpManagedPaths[toJsonPointer(['mcpServers', name])] = entry;
      }
    }
    if (Object.keys(mcpManagedPaths).length > 0) {
      operations.push({
        kind: 'merge-structured',
        adapterId: ADAPTER_ID,
        targetPath: path.join(agyConfigDir, 'mcp_config.json'),
        format: 'json',
        managedPaths: mcpManagedPaths,
        managedId: `${ADAPTER_ID}:mcp`,
      });
    }

    // 6. Hooks -> ~/.gemini/config/hooks.json (named hooks schema per agy-customizations/docs/hooks.md)
    const hooks = filterByTargetAndOs(ir.hooks, ADAPTER_ID, platform).filter((h) => h.enabled);
    if (hooks.length > 0) {
      const hooksManagedPaths: Record<string, unknown> = {};
      for (const rawHook of hooks) {
        const hook = ctx.resolveValue(rawHook);
        const handler = {
          type: 'command',
          command: hook.command,
          timeout: hook.timeout,
        };
        const isToolEvent = hook.event === 'PreToolUse' || hook.event === 'PostToolUse';
        const eventPayload = isToolEvent
          ? [
              {
                matcher: mapAbstractHookMatcher(hook.matcher, 'antigravity'),
                hooks: [handler],
              },
            ]
          : [handler];

        hooksManagedPaths[toJsonPointer([hook.id])] = {
          enabled: hook.enabled,
          [hook.event]: eventPayload,
        };
      }
      operations.push({
        kind: 'merge-structured',
        adapterId: ADAPTER_ID,
        targetPath: path.join(agyConfigDir, 'hooks.json'),
        format: 'json',
        managedPaths: hooksManagedPaths,
        managedId: `${ADAPTER_ID}:hooks`,
      });
    }

    // 7. Overrides -> ~/.gemini/config/config.json
    const rawOverrides = ir.overrides[ADAPTER_ID];
    if (rawOverrides && Object.keys(rawOverrides).length > 0) {
      operations.push({
        kind: 'merge-structured',
        adapterId: ADAPTER_ID,
        targetPath: path.join(agyConfigDir, 'config.json'),
        format: 'json',
        managedPaths: flattenOverridesToManagedPaths(ctx.resolveValue(rawOverrides)),
        managedId: `${ADAPTER_ID}:overrides`,
      });
    }

    return { adapterId: ADAPTER_ID, operations, diagnostics };
  },

  async importExisting(ctx: ImportContext): Promise<ImportedFragments> {
    const fragments = createEmptyFragments(ADAPTER_ID);
    const agyConfigDir = expandHome('~/.gemini/config', ctx.runtime.homeDir);

    fragments.rules.push(
      ...(await readMarkdownRulesFromDir(path.join(agyConfigDir, 'rules'), 'antigravity')),
    );
    fragments.skills.push(...(await readSkillsFromDir(path.join(agyConfigDir, 'skills'))));

    const agentsDir = path.join(agyConfigDir, 'agents');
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
          description: typeof fm.description === 'string' ? fm.description : `Antigravity agent ${name}`,
          tools: reverseMapAntigravityTools(fm.tools),
          systemPrompt: parsed.content.trim(),
        });
      }
    }

    const mcpJson = await readJsonSafe(path.join(agyConfigDir, 'mcp_config.json'));
    if (mcpJson?.mcpServers && typeof mcpJson.mcpServers === 'object') {
      for (const [name, raw] of Object.entries(mcpJson.mcpServers as Record<string, unknown>)) {
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          const normalized = normalizeImportedMcpServer(raw as Record<string, unknown>);
          if (normalized) fragments.mcp[name] = normalized;
        }
      }
    }

    const hooksJson = await readJsonSafe(path.join(agyConfigDir, 'hooks.json'));
    if (hooksJson) {
      const validEvents: HookSpec['event'][] = [
        'SessionStart',
        'PreToolUse',
        'PostToolUse',
        'PreInvocation',
        'PostInvocation',
        'Stop',
      ];
      for (const [hookId, hookDef] of Object.entries(hooksJson)) {
        if (!hookDef || typeof hookDef !== 'object' || Array.isArray(hookDef)) continue;
        const def = hookDef as Record<string, unknown>;
        const enabled = def.enabled !== false;
        for (const ev of validEvents) {
          const evVal = def[ev];
          if (!Array.isArray(evVal)) continue;
          if (ev === 'PreToolUse' || ev === 'PostToolUse') {
            for (const g of evVal) {
              if (!g || typeof g !== 'object') continue;
              const grp = g as { matcher?: string; hooks?: Array<{ command?: string; timeout?: number }> };
              for (const h of grp.hooks ?? []) {
                if (typeof h.command === 'string' && h.command.trim()) {
                  fragments.hooks.push({
                    id: hookId,
                    enabled,
                    event: ev,
                    matcher: grp.matcher || 'all',
                    command: h.command,
                    timeout: typeof h.timeout === 'number' ? h.timeout : 30,
                  });
                }
              }
            }
          } else {
            for (const h of evVal as Array<{ command?: string; timeout?: number }>) {
              if (h && typeof h.command === 'string' && h.command.trim()) {
                fragments.hooks.push({
                  id: hookId,
                  enabled,
                  event: ev,
                  matcher: 'all',
                  command: h.command,
                  timeout: typeof h.timeout === 'number' ? h.timeout : 30,
                });
              }
            }
          }
        }
      }
    }

    return fragments;
  },
};
