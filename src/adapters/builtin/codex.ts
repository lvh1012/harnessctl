import fs from 'node:fs/promises';
import path from 'node:path';
import matter from 'gray-matter';
import * as TOML from 'smol-toml';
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
  mapAbstractHookMatcher,
  normalizeImportedMcpServer,
  readSkillsFromDir,
  renderMarkdownWithFrontmatter,
  wrapWindowsStdioCommand,
} from '../helpers';

const ADAPTER_ID = 'codex';

export const codexAdapter: AgentAdapter = {
  id: ADAPTER_ID,
  displayName: 'OpenAI Codex CLI (~/.codex)',
  source: 'builtin',
  capabilities: {
    rules: true,
    skills: true,
    commands: true,
    subagents: false,
    mcp: true,
    hooks: true,
    overrides: true,
  },

  async detect(ctx: RuntimeContext) {
    return detectPathsExist(['~/.codex'], ctx.homeDir);
  },

  async compile(ir: CanonicalHarness, ctx: CompileContext): Promise<CompileOutput> {
    const operations: FileOperation[] = [];
    const diagnostics: CompatibilityDiagnostic[] = [];
    const { homeDir, platform } = ctx.runtime;

    const codexDir = expandHome('~/.codex', homeDir);
    const configTomlPath = path.join(codexDir, 'config.toml');

    // 1. Rules -> ~/.codex/AGENTS.md (always_on only)
    const rules = filterByTargetAndOs(ir.rules, ADAPTER_ID, platform).filter((r) => r.enabled);
    const alwaysOn = rules.filter((r) => r.trigger === 'always_on');
    for (const skipped of rules.filter((r) => r.trigger !== 'always_on')) {
      diagnostics.push({
        adapterId: ADAPTER_ID,
        severity: 'skipped',
        feature: 'rules',
        itemName: skipped.id,
        message: `Rule '${skipped.id}' (${skipped.trigger}) skipped; ~/.codex/AGENTS.md only supports always_on rules.`,
      });
    }
    const combined = joinRulesMarkdown(alwaysOn, ir.manifest.options.defaultRuleJoinSeparator);
    if (combined) {
      operations.push({
        kind: 'write-file',
        adapterId: ADAPTER_ID,
        targetPath: path.join(codexDir, 'AGENTS.md'),
        content: combined,
        managedId: `${ADAPTER_ID}:rules:AGENTS.md`,
      });
    }

    // 2. Skills -> ~/.codex/skills/<name>/
    const skills = filterByTargetAndOs(ir.skills, ADAPTER_ID, platform);
    for (const skill of skills) {
      operations.push({
        kind: 'copy-dir',
        adapterId: ADAPTER_ID,
        sourceDir: skill.dirPath,
        targetDir: path.join(codexDir, 'skills', skill.name),
        managedId: `${ADAPTER_ID}:skill:${skill.name}`,
        fileOverrides: {
          'SKILL.md': ensureSkillFrontmatter(skill),
        },
      });
    }

    // 3. Commands -> ~/.codex/prompts/<name>.md
    const commands = filterByTargetAndOs(ir.commands, ADAPTER_ID, platform);
    for (const cmd of commands) {
      operations.push({
        kind: 'write-file',
        adapterId: ADAPTER_ID,
        targetPath: path.join(codexDir, 'prompts', `${cmd.name}.md`),
        content: renderMarkdownWithFrontmatter(
          {
            description: cmd.description,
            ...(cmd.argumentHint ? { 'argument-hint': cmd.argumentHint } : {}),
          },
          cmd.body,
        ),
        managedId: `${ADAPTER_ID}:prompt:${cmd.name}`,
      });
    }

    // 4. Subagents -> not natively file-based globally
    const subagents = filterByTargetAndOs(ir.subagents, ADAPTER_ID, platform);
    if (subagents.length > 0) {
      diagnostics.push({
        adapterId: ADAPTER_ID,
        severity: 'skipped',
        feature: 'subagents',
        message: `Codex CLI does not use standalone global subagent markdown files (${subagents.length} skipped).`,
      });
    }

    // 5. MCP + Hooks + Overrides -> ~/.codex/config.toml (Smart Merge TOML)
    const tomlManagedPaths: Record<string, unknown> = {};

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
        const entry: Record<string, unknown> = {
          command: wrapped.command,
        };
        if (wrapped.args.length > 0) entry.args = wrapped.args;
        if (Object.keys(srv.env).length > 0) entry.env = srv.env;
        if (srv.cwd) entry.cwd = expandHome(srv.cwd, homeDir);
        tomlManagedPaths[toJsonPointer(['mcp_servers', name])] = entry;
      } else if (srv.url) {
        const entry: Record<string, unknown> = {
          url: srv.url,
        };
        if (srv.bearerTokenSecret) {
          entry.bearer_token_env_var = srv.bearerTokenSecret;
        }
        if (Object.keys(srv.headers).length > 0) {
          entry.http_headers = srv.headers;
        }
        tomlManagedPaths[toJsonPointer(['mcp_servers', name])] = entry;
      }
    }

    // Hooks -> [hooks.<Event>]
    const hooks = filterByTargetAndOs(ir.hooks, ADAPTER_ID, platform).filter((h) => h.enabled);
    const hooksByEvent: Record<string, Array<Record<string, unknown>>> = {};
    for (const rawHook of hooks) {
      const hook = ctx.resolveValue(rawHook);
      let codexEvent: string | null = hook.event;
      if (hook.event === 'PreInvocation') {
        codexEvent = 'UserPromptSubmit';
        diagnostics.push({
          adapterId: ADAPTER_ID,
          severity: 'info',
          feature: 'hooks',
          itemName: hook.id,
          message: `Hook '${hook.id}': mapped PreInvocation -> Codex UserPromptSubmit.`,
        });
      } else if (hook.event === 'PostInvocation') {
        diagnostics.push({
          adapterId: ADAPTER_ID,
          severity: 'skipped',
          feature: 'hooks',
          itemName: hook.id,
          message: `Hook '${hook.id}': Codex CLI has no PostInvocation hook event (skipped).`,
        });
        continue;
      }
      if (!codexEvent) continue;
      const list = (hooksByEvent[codexEvent] ??= []);
      list.push({
        ...(codexEvent === 'PreToolUse' || codexEvent === 'PostToolUse'
          ? { matcher: mapAbstractHookMatcher(hook.matcher, 'codex') }
          : {}),
        command: hook.command,
        timeout: hook.timeout,
      });
    }

    for (const [eventName, handlers] of Object.entries(hooksByEvent)) {
      tomlManagedPaths[toJsonPointer(['hooks', eventName])] = { handlers };
    }

    // Overrides -> config.toml
    const rawOverrides = ir.overrides[ADAPTER_ID];
    if (rawOverrides && Object.keys(rawOverrides).length > 0) {
      Object.assign(
        tomlManagedPaths,
        flattenOverridesToManagedPaths(ctx.resolveValue(rawOverrides)),
      );
    }

    if (Object.keys(tomlManagedPaths).length > 0) {
      operations.push({
        kind: 'merge-structured',
        adapterId: ADAPTER_ID,
        targetPath: configTomlPath,
        format: 'toml',
        managedPaths: tomlManagedPaths,
        managedId: `${ADAPTER_ID}:config.toml`,
      });
    }

    return { adapterId: ADAPTER_ID, operations, diagnostics };
  },

  async importExisting(ctx: ImportContext): Promise<ImportedFragments> {
    const fragments = createEmptyFragments(ADAPTER_ID);
    const codexDir = expandHome('~/.codex', ctx.runtime.homeDir);

    const agentsMd = path.join(codexDir, 'AGENTS.md');
    if (await fileExists(agentsMd)) {
      const content = (await fs.readFile(agentsMd, 'utf8')).trim();
      if (content) {
        fragments.rules.push({
          id: 'codex-core',
          title: 'Imported Codex AGENTS.md',
          trigger: 'always_on',
          content,
        });
      }
    }

    fragments.skills.push(...(await readSkillsFromDir(path.join(codexDir, 'skills'))));

    const promptsDir = path.join(codexDir, 'prompts');
    if (await isDirectory(promptsDir)) {
      const entries = (await fs.readdir(promptsDir, { withFileTypes: true })).filter(
        (e) => e.isFile() && e.name.endsWith('.md'),
      );
      for (const entry of entries) {
        const raw = await fs.readFile(path.join(promptsDir, entry.name), 'utf8');
        const parsed = matter(raw);
        const fm = parsed.data as Record<string, unknown>;
        const name = entry.name.replace(/\.md$/i, '');
        fragments.commands.push({
          name,
          description: typeof fm.description === 'string' ? fm.description : `Codex prompt ${name}`,
          argumentHint: typeof fm['argument-hint'] === 'string' ? fm['argument-hint'] : undefined,
          body: parsed.content.trim(),
        });
      }
    }

    const configTomlPath = path.join(codexDir, 'config.toml');
    if (await fileExists(configTomlPath)) {
      try {
        const raw = await fs.readFile(configTomlPath, 'utf8');
        const parsed = TOML.parse(raw) as Record<string, unknown>;
        if (parsed.mcp_servers && typeof parsed.mcp_servers === 'object') {
          for (const [name, srvRaw] of Object.entries(
            parsed.mcp_servers as Record<string, unknown>,
          )) {
            if (srvRaw && typeof srvRaw === 'object' && !Array.isArray(srvRaw)) {
              const normalized = normalizeImportedMcpServer(srvRaw as Record<string, unknown>);
              if (normalized) fragments.mcp[name] = normalized;
            }
          }
        }
        for (const k of ['model', 'approval_policy', 'sandbox_mode', 'model_reasoning_effort']) {
          if (k in parsed) {
            fragments.overrides[k] = parsed[k];
          }
        }
      } catch (err) {
        fragments.notes.push(
          `Could not parse ~/.codex/config.toml: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return fragments;
  },
};
