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
import { expandHome, fileExists, isDirectory } from '../../core/paths';
import { toJsonPointer } from '../../core/smart-merge';
import {
  convertCommandArgsPlaceholder,
  createEmptyFragments,
  detectPathsExist,
  ensureSkillFrontmatter,
  filterByTargetAndOs,
  flattenOverridesToManagedPaths,
  joinRulesMarkdown,
  mapAbstractHookMatcher,
  mapAbstractToolsForClaude,
  normalizeImportedMcpServer,
  readJsonSafe,
  readMarkdownRulesFromDir,
  readSkillsFromDir,
  renderMarkdownWithFrontmatter,
  wrapWindowsStdioCommand,
} from '../helpers';

const ADAPTER_ID = 'claude-code';

function reverseMapClaudeTools(rawTools: unknown): AbstractTool[] {
  const list = Array.isArray(rawTools)
    ? rawTools.map(String)
    : typeof rawTools === 'string'
      ? rawTools.split(',').map((s) => s.trim())
      : [];
  if (list.length === 0) return ['all'];
  const out = new Set<AbstractTool>();
  for (const t of list) {
    if (['Read', 'Glob', 'Grep'].includes(t)) out.add('read');
    else if (['Edit', 'MultiEdit'].includes(t)) out.add('edit');
    else if (t === 'Write') out.add('write');
    else if (t === 'Bash') out.add('shell');
    else if (['WebSearch', 'WebFetch'].includes(t)) out.add('search_web');
  }
  return out.size > 0 ? [...out] : ['all'];
}

export const claudeCodeAdapter: AgentAdapter = {
  id: ADAPTER_ID,
  displayName: 'Claude Code (~/.claude)',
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
    return detectPathsExist(['~/.claude', '~/.claude.json'], ctx.homeDir);
  },

  async compile(ir: CanonicalHarness, ctx: CompileContext): Promise<CompileOutput> {
    const operations: FileOperation[] = [];
    const diagnostics: CompatibilityDiagnostic[] = [];
    const { homeDir, platform } = ctx.runtime;

    const claudeDir = expandHome('~/.claude', homeDir);
    const claudeJsonPath = expandHome('~/.claude.json', homeDir);
    const settingsJsonPath = path.join(claudeDir, 'settings.json');

    // 1. Rules: always_on -> ~/.claude/CLAUDE.md; conditional -> ~/.claude/rules/<id>.md
    const rules = filterByTargetAndOs(ir.rules, ADAPTER_ID, platform).filter((r) => r.enabled);
    const alwaysOn = rules.filter((r) => r.trigger === 'always_on');
    const modular = rules.filter((r) => r.trigger !== 'always_on');

    const combined = joinRulesMarkdown(alwaysOn, ir.manifest.options.defaultRuleJoinSeparator);
    if (combined) {
      operations.push({
        kind: 'write-file',
        adapterId: ADAPTER_ID,
        targetPath: path.join(claudeDir, 'CLAUDE.md'),
        content: combined,
        managedId: `${ADAPTER_ID}:rules:CLAUDE.md`,
      });
    }

    for (const rule of modular) {
      const fm: Record<string, unknown> = {};
      if (rule.globs.length > 0) fm.paths = rule.globs;
      if (rule.description) fm.description = rule.description;
      operations.push({
        kind: 'write-file',
        adapterId: ADAPTER_ID,
        targetPath: path.join(claudeDir, 'rules', `${rule.id}.md`),
        content: renderMarkdownWithFrontmatter(fm, rule.content),
        managedId: `${ADAPTER_ID}:rule:${rule.id}`,
      });
    }

    // 2. Skills -> ~/.claude/skills/<name>/
    const skills = filterByTargetAndOs(ir.skills, ADAPTER_ID, platform);
    for (const skill of skills) {
      operations.push({
        kind: 'copy-dir',
        adapterId: ADAPTER_ID,
        sourceDir: skill.dirPath,
        targetDir: path.join(claudeDir, 'skills', skill.name),
        managedId: `${ADAPTER_ID}:skill:${skill.name}`,
        fileOverrides: {
          'SKILL.md': ensureSkillFrontmatter(skill),
        },
      });
    }

    // 3. Commands -> ~/.claude/commands/<name>.md
    const commands = filterByTargetAndOs(ir.commands, ADAPTER_ID, platform);
    for (const cmd of commands) {
      const body = convertCommandArgsPlaceholder(cmd.body, 'claude');
      operations.push({
        kind: 'write-file',
        adapterId: ADAPTER_ID,
        targetPath: path.join(claudeDir, 'commands', `${cmd.name}.md`),
        content: renderMarkdownWithFrontmatter(
          {
            description: cmd.description,
            ...(cmd.argumentHint ? { 'argument-hint': cmd.argumentHint } : {}),
          },
          body,
        ),
        managedId: `${ADAPTER_ID}:command:${cmd.name}`,
      });
    }

    // 4. Subagents -> ~/.claude/agents/<name>.md
    const subagents = filterByTargetAndOs(ir.subagents, ADAPTER_ID, platform);
    for (const sub of subagents) {
      const claudeTools = mapAbstractToolsForClaude(sub.tools);
      operations.push({
        kind: 'write-file',
        adapterId: ADAPTER_ID,
        targetPath: path.join(claudeDir, 'agents', `${sub.name}.md`),
        content: renderMarkdownWithFrontmatter(
          {
            name: sub.name,
            description: sub.description,
            tools: claudeTools.join(', '),
            ...(sub.model ? { model: sub.model } : {}),
          },
          sub.systemPrompt,
        ),
        managedId: `${ADAPTER_ID}:subagent:${sub.name}`,
      });
    }

    // 5. MCP -> ~/.claude.json (Smart Merge top-level mcpServers; preserves auth/projects!)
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
        targetPath: claudeJsonPath,
        format: 'json',
        managedPaths: mcpManagedPaths,
        managedId: `${ADAPTER_ID}:mcp`,
      });
    }

    // 6. Hooks -> ~/.claude/settings.json (Smart Merge under hooks.<Event>)
    const hooks = filterByTargetAndOs(ir.hooks, ADAPTER_ID, platform).filter((h) => h.enabled);
    const hooksByEvent: Record<string, Array<{ matcher?: string; hooks: Array<Record<string, unknown>> }>> = {};

    for (const rawHook of hooks) {
      const hook = ctx.resolveValue(rawHook);
      let claudeEvent: string | null = hook.event;
      if (hook.event === 'PreInvocation') {
        claudeEvent = 'UserPromptSubmit';
        diagnostics.push({
          adapterId: ADAPTER_ID,
          severity: 'info',
          feature: 'hooks',
          itemName: hook.id,
          message: `Hook '${hook.id}': mapped canonical PreInvocation -> Claude Code UserPromptSubmit.`,
        });
      } else if (hook.event === 'PostInvocation') {
        diagnostics.push({
          adapterId: ADAPTER_ID,
          severity: 'skipped',
          feature: 'hooks',
          itemName: hook.id,
          message: `Hook '${hook.id}': Claude Code has no direct PostInvocation hook event (skipped).`,
        });
        continue;
      }

      if (!claudeEvent) continue;
      const list = (hooksByEvent[claudeEvent] ??= []);
      const matcher =
        claudeEvent === 'PreToolUse' || claudeEvent === 'PostToolUse'
          ? mapAbstractHookMatcher(hook.matcher, 'claude-code')
          : undefined;
      list.push({
        ...(matcher ? { matcher } : {}),
        hooks: [
          {
            type: 'command',
            command: hook.command,
            timeout: hook.timeout,
          },
        ],
      });
    }

    const settingsManagedPaths: Record<string, unknown> = {};
    for (const [eventName, groups] of Object.entries(hooksByEvent)) {
      settingsManagedPaths[toJsonPointer(['hooks', eventName])] = groups;
    }

    // 7. Overrides -> ~/.claude/settings.json
    const rawOverrides = ir.overrides[ADAPTER_ID];
    if (rawOverrides && Object.keys(rawOverrides).length > 0) {
      Object.assign(
        settingsManagedPaths,
        flattenOverridesToManagedPaths(ctx.resolveValue(rawOverrides)),
      );
    }

    if (Object.keys(settingsManagedPaths).length > 0) {
      operations.push({
        kind: 'merge-structured',
        adapterId: ADAPTER_ID,
        targetPath: settingsJsonPath,
        format: 'json',
        managedPaths: settingsManagedPaths,
        managedId: `${ADAPTER_ID}:settings`,
      });
    }

    return { adapterId: ADAPTER_ID, operations, diagnostics };
  },

  async importExisting(ctx: ImportContext): Promise<ImportedFragments> {
    const fragments = createEmptyFragments(ADAPTER_ID);
    const claudeDir = expandHome('~/.claude', ctx.runtime.homeDir);
    const claudeJsonPath = expandHome('~/.claude.json', ctx.runtime.homeDir);

    // CLAUDE.md
    const claudeMd = path.join(claudeDir, 'CLAUDE.md');
    if (await fileExists(claudeMd)) {
      const content = (await fs.readFile(claudeMd, 'utf8')).trim();
      if (content) {
        fragments.rules.push({
          id: 'claude-core',
          title: 'Imported CLAUDE.md',
          trigger: 'always_on',
          content,
        });
      }
    }

    // ~/.claude/rules/*.md
    fragments.rules.push(
      ...(await readMarkdownRulesFromDir(path.join(claudeDir, 'rules'), 'claude')),
    );

    // ~/.claude/skills/
    fragments.skills.push(...(await readSkillsFromDir(path.join(claudeDir, 'skills'))));

    // ~/.claude/commands/*.md
    const commandsDir = path.join(claudeDir, 'commands');
    if (await isDirectory(commandsDir)) {
      const entries = (await fs.readdir(commandsDir, { withFileTypes: true })).filter(
        (e) => e.isFile() && e.name.endsWith('.md'),
      );
      for (const entry of entries) {
        const raw = await fs.readFile(path.join(commandsDir, entry.name), 'utf8');
        const parsed = matter(raw);
        const fm = parsed.data as Record<string, unknown>;
        const name = entry.name.replace(/\.md$/i, '');
        fragments.commands.push({
          name,
          description: typeof fm.description === 'string' ? fm.description : `Claude command ${name}`,
          argumentHint: typeof fm['argument-hint'] === 'string' ? fm['argument-hint'] : undefined,
          body: parsed.content.trim(),
        });
      }
    }

    // ~/.claude/agents/*.md
    const agentsDir = path.join(claudeDir, 'agents');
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
          description: typeof fm.description === 'string' ? fm.description : `Claude agent ${name}`,
          tools: reverseMapClaudeTools(fm.tools),
          model: typeof fm.model === 'string' ? fm.model : undefined,
          systemPrompt: parsed.content.trim(),
        });
      }
    }

    // ~/.claude.json top-level mcpServers
    const claudeJson = await readJsonSafe(claudeJsonPath);
    if (claudeJson?.mcpServers && typeof claudeJson.mcpServers === 'object') {
      for (const [name, raw] of Object.entries(claudeJson.mcpServers as Record<string, unknown>)) {
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          const normalized = normalizeImportedMcpServer(raw as Record<string, unknown>);
          if (normalized) fragments.mcp[name] = normalized;
        }
      }
    }

    // ~/.claude/settings.json -> hooks + selected portable overrides (model, permissions)
    const settingsJson = await readJsonSafe(path.join(claudeDir, 'settings.json'));
    if (settingsJson) {
      if (settingsJson.hooks && typeof settingsJson.hooks === 'object') {
        let idx = 0;
        for (const [event, groups] of Object.entries(
          settingsJson.hooks as Record<string, unknown>,
        )) {
          const mappedEvent: HookSpec['event'] | null =
            event === 'SessionStart' ||
            event === 'PreToolUse' ||
            event === 'PostToolUse' ||
            event === 'Stop'
              ? event
              : event === 'UserPromptSubmit'
                ? 'PreInvocation'
                : null;
          if (!mappedEvent || !Array.isArray(groups)) continue;

          for (const g of groups) {
            if (!g || typeof g !== 'object') continue;
            const grp = g as { matcher?: string; hooks?: Array<{ command?: string; timeout?: number }> };
            const handlers = Array.isArray(grp.hooks) ? grp.hooks : [];
            for (const h of handlers) {
              if (typeof h.command !== 'string' || !h.command.trim()) continue;
              idx++;
              fragments.hooks.push({
                id: `claude-${mappedEvent.toLowerCase()}-${idx}`,
                enabled: true,
                event: mappedEvent,
                matcher: grp.matcher || 'all',
                command: h.command,
                timeout: typeof h.timeout === 'number' ? h.timeout : 30,
                targets: [ADAPTER_ID],
              });
            }
          }
        }
      }

      const portableOverrideKeys = ['model', 'permissions', 'env'];
      for (const k of portableOverrideKeys) {
        if (k in settingsJson) {
          fragments.overrides[k] = settingsJson[k];
        }
      }
    }

    return fragments;
  },
};
