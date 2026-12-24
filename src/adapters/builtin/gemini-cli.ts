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
import { expandHome, fileExists, isDirectory, walkFilesRecursive } from '../../core/paths';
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
  normalizeImportedMcpServer,
  readJsonSafe,
  readSkillsFromDir,
  renderMarkdownWithFrontmatter,
  wrapWindowsStdioCommand,
} from '../helpers';

const ADAPTER_ID = 'gemini-cli';

export const geminiCliAdapter: AgentAdapter = {
  id: ADAPTER_ID,
  displayName: 'Gemini CLI (~/.gemini)',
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
    return detectPathsExist(['~/.gemini/settings.json', '~/.gemini/GEMINI.md'], ctx.homeDir);
  },

  async compile(ir: CanonicalHarness, ctx: CompileContext): Promise<CompileOutput> {
    const operations: FileOperation[] = [];
    const diagnostics: CompatibilityDiagnostic[] = [];
    const { homeDir, platform } = ctx.runtime;

    const geminiDir = expandHome('~/.gemini', homeDir);
    const settingsPath = path.join(geminiDir, 'settings.json');

    // 1. Rules -> ~/.gemini/GEMINI.md (always_on only)
    const rules = filterByTargetAndOs(ir.rules, ADAPTER_ID, platform).filter((r) => r.enabled);
    const alwaysOn = rules.filter((r) => r.trigger === 'always_on');
    for (const skipped of rules.filter((r) => r.trigger !== 'always_on')) {
      diagnostics.push({
        adapterId: ADAPTER_ID,
        severity: 'skipped',
        feature: 'rules',
        itemName: skipped.id,
        message: `Rule '${skipped.id}' (${skipped.trigger}) skipped; ~/.gemini/GEMINI.md only supports always_on rules.`,
      });
    }
    const combined = joinRulesMarkdown(alwaysOn, ir.manifest.options.defaultRuleJoinSeparator);
    if (combined) {
      operations.push({
        kind: 'write-file',
        adapterId: ADAPTER_ID,
        targetPath: path.join(geminiDir, 'GEMINI.md'),
        content: combined,
        managedId: `${ADAPTER_ID}:rules:GEMINI.md`,
      });
    }

    // 2. Skills -> ~/.gemini/skills/<name>/
    const skills = filterByTargetAndOs(ir.skills, ADAPTER_ID, platform);
    for (const skill of skills) {
      operations.push({
        kind: 'copy-dir',
        adapterId: ADAPTER_ID,
        sourceDir: skill.dirPath,
        targetDir: path.join(geminiDir, 'skills', skill.name),
        managedId: `${ADAPTER_ID}:skill:${skill.name}`,
        fileOverrides: {
          'SKILL.md': ensureSkillFrontmatter(skill),
        },
      });
    }

    // 3. Commands -> ~/.gemini/commands/<name>.toml
    const commands = filterByTargetAndOs(ir.commands, ADAPTER_ID, platform);
    for (const cmd of commands) {
      const prompt = convertCommandArgsPlaceholder(cmd.body, 'gemini');
      const tomlContent =
        TOML.stringify({
          description: cmd.description || `Command ${cmd.name}`,
          prompt,
        }) + '\n';
      operations.push({
        kind: 'write-file',
        adapterId: ADAPTER_ID,
        targetPath: path.join(geminiDir, 'commands', `${cmd.name}.toml`),
        content: tomlContent,
        managedId: `${ADAPTER_ID}:command:${cmd.name}`,
      });
    }

    // 4. Subagents -> ~/.gemini/agents/<name>.md
    const subagents = filterByTargetAndOs(ir.subagents, ADAPTER_ID, platform);
    for (const sub of subagents) {
      operations.push({
        kind: 'write-file',
        adapterId: ADAPTER_ID,
        targetPath: path.join(geminiDir, 'agents', `${sub.name}.md`),
        content: renderMarkdownWithFrontmatter(
          {
            name: sub.name,
            description: sub.description,
            ...(sub.model ? { model: sub.model } : {}),
          },
          sub.systemPrompt,
        ),
        managedId: `${ADAPTER_ID}:subagent:${sub.name}`,
      });
    }

    // 5. MCP + Hooks + Overrides -> ~/.gemini/settings.json
    const settingsManagedPaths: Record<string, unknown> = {};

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
        settingsManagedPaths[toJsonPointer(['mcpServers', name])] = {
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
        // Gemini CLI distinguishes Streamable HTTP (`httpUrl`) from legacy SSE (`url`)
        const urlKey = srv.transport === 'sse' ? 'url' : 'httpUrl';
        settingsManagedPaths[toJsonPointer(['mcpServers', name])] = {
          [urlKey]: srv.url,
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
        };
      }
    }

    // Hooks -> settings.json `hooks`
    const hooks = filterByTargetAndOs(ir.hooks, ADAPTER_ID, platform).filter((h) => h.enabled);
    const hooksByEvent: Record<string, Array<Record<string, unknown>>> = {};
    for (const rawHook of hooks) {
      const hook = ctx.resolveValue(rawHook);
      const list = (hooksByEvent[hook.event] ??= []);
      list.push({
        ...(hook.event === 'PreToolUse' || hook.event === 'PostToolUse'
          ? { matcher: mapAbstractHookMatcher(hook.matcher, 'gemini-cli') }
          : {}),
        hooks: [
          {
            type: 'command',
            command: hook.command,
            timeout: hook.timeout * 1000,
          },
        ],
      });
    }
    for (const [eventName, groups] of Object.entries(hooksByEvent)) {
      settingsManagedPaths[toJsonPointer(['hooks', eventName])] = groups;
    }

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
        targetPath: settingsPath,
        format: 'json',
        managedPaths: settingsManagedPaths,
        managedId: `${ADAPTER_ID}:settings`,
      });
    }

    return { adapterId: ADAPTER_ID, operations, diagnostics };
  },

  async importExisting(ctx: ImportContext): Promise<ImportedFragments> {
    const fragments = createEmptyFragments(ADAPTER_ID);
    const geminiDir = expandHome('~/.gemini', ctx.runtime.homeDir);

    const geminiMd = path.join(geminiDir, 'GEMINI.md');
    if (await fileExists(geminiMd)) {
      const content = (await fs.readFile(geminiMd, 'utf8')).trim();
      if (content) {
        fragments.rules.push({
          id: 'gemini-cli-core',
          title: 'Imported GEMINI.md',
          trigger: 'always_on',
          content,
        });
      }
    }

    fragments.skills.push(...(await readSkillsFromDir(path.join(geminiDir, 'skills'))));

    // ~/.gemini/commands/**/*.toml
    const cmdsDir = path.join(geminiDir, 'commands');
    if (await isDirectory(cmdsDir)) {
      const files = (await walkFilesRecursive(cmdsDir)).filter((f) => f.endsWith('.toml'));
      for (const file of files) {
        try {
          const raw = await fs.readFile(file, 'utf8');
          const parsed = TOML.parse(raw) as Record<string, unknown>;
          const rel = path.relative(cmdsDir, file).replace(/\\/g, '/').replace(/\.toml$/i, '');
          const name = rel.replace(/\//g, '-');
          if (typeof parsed.prompt === 'string') {
            fragments.commands.push({
              name,
              description:
                typeof parsed.description === 'string'
                  ? parsed.description
                  : `Gemini CLI command ${name}`,
              body: parsed.prompt.replace(/\{\{args\}\}/g, '$ARGUMENTS').trim(),
            });
          }
        } catch {
          // Ignore invalid TOML command files
        }
      }
    }

    const agentsDir = path.join(geminiDir, 'agents');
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
          description: typeof fm.description === 'string' ? fm.description : `Gemini agent ${name}`,
          tools: ['all'],
          model: typeof fm.model === 'string' ? fm.model : undefined,
          systemPrompt: parsed.content.trim(),
        });
      }
    }

    const settings = await readJsonSafe(path.join(geminiDir, 'settings.json'));
    if (settings) {
      if (settings.mcpServers && typeof settings.mcpServers === 'object') {
        for (const [name, raw] of Object.entries(settings.mcpServers as Record<string, unknown>)) {
          if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            const normalized = normalizeImportedMcpServer(raw as Record<string, unknown>);
            if (normalized) fragments.mcp[name] = normalized;
          }
        }
      }
      for (const k of ['general', 'ui', 'context']) {
        if (k in settings) {
          fragments.overrides[k] = settings[k];
        }
      }
    }

    return fragments;
  },
};
