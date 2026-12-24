import path from 'node:path';
import * as TOML from 'smol-toml';
import type {
  AgentAdapter,
  CompatibilityDiagnostic,
  CompileContext,
  CompileOutput,
  DeclarativeAdapterSpec,
  FileOperation,
} from '../types/adapter';
import type { CanonicalHarness } from '../types/canonical';
import type { RuntimeContext } from '../types/os';
import { expandHome } from '../core/paths';
import { toJsonPointer } from '../core/smart-merge';
import {
  convertCommandArgsPlaceholder,
  detectPathsExist,
  ensureSkillFrontmatter,
  filterByTargetAndOs,
  flattenOverridesToManagedPaths,
  joinRulesMarkdown,
  renderMarkdownWithFrontmatter,
  wrapWindowsStdioCommand,
} from './helpers';

function interpolateTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, k: string) => vars[k] ?? '');
}

export function createDeclarativeAdapter(spec: DeclarativeAdapterSpec): AgentAdapter {
  const effectiveCapabilities = {
    rules: spec.capabilities.rules || Boolean(spec.targets.rules),
    skills: spec.capabilities.skills || Boolean(spec.targets.skills),
    commands: spec.capabilities.commands || Boolean(spec.targets.commands),
    subagents: spec.capabilities.subagents || Boolean(spec.targets.subagents),
    mcp: spec.capabilities.mcp || Boolean(spec.targets.mcp),
    hooks: spec.capabilities.hooks,
    overrides: spec.capabilities.overrides || Boolean(spec.targets.overrides),
  };

  return {
    id: spec.id,
    displayName: spec.displayName,
    source: 'declarative-yaml',
    capabilities: effectiveCapabilities,

    async detect(ctx: RuntimeContext) {
      return detectPathsExist(spec.detect.paths, ctx.homeDir);
    },

    async compile(ir: CanonicalHarness, ctx: CompileContext): Promise<CompileOutput> {
      const operations: FileOperation[] = [];
      const diagnostics: CompatibilityDiagnostic[] = [];
      const { homeDir, platform } = ctx.runtime;

      // 1. Rules
      const rulesForTarget = filterByTargetAndOs(ir.rules, spec.id, platform).filter(
        (r) => r.enabled,
      );
      if (spec.targets.rules) {
        const rulesCfg = spec.targets.rules;
        const selectedRules = rulesCfg.onlyAlwaysOn
          ? rulesForTarget.filter((r) => r.trigger === 'always_on')
          : rulesForTarget;

        if (rulesCfg.onlyAlwaysOn) {
          for (const skipped of rulesForTarget.filter((r) => r.trigger !== 'always_on')) {
            diagnostics.push({
              adapterId: spec.id,
              severity: 'skipped',
              feature: 'rules',
              itemName: skipped.id,
              message: `Rule trigger '${skipped.trigger}' skipped (adapter configured for always_on rules only).`,
            });
          }
        }

        if (rulesCfg.mode === 'single-file') {
          const joined = joinRulesMarkdown(
            selectedRules,
            rulesCfg.joinSeparator ?? ir.manifest.options.defaultRuleJoinSeparator,
          );
          if (joined) {
            const content = rulesCfg.frontmatter
              ? renderMarkdownWithFrontmatter(rulesCfg.frontmatter, joined)
              : joined;
            operations.push({
              kind: 'write-file',
              adapterId: spec.id,
              targetPath: expandHome(rulesCfg.path, homeDir),
              content,
              managedId: `${spec.id}:rules:combined`,
            });
          }
        } else {
          for (const rule of selectedRules) {
            const fm: Record<string, unknown> = { ...(rulesCfg.frontmatter ?? {}) };
            if (rule.description) fm.description = rule.description;
            if (rule.globs.length > 0) fm.globs = rule.globs.join(', ');
            const content =
              Object.keys(fm).length > 0
                ? renderMarkdownWithFrontmatter(fm, rule.content)
                : rule.content.trim() + '\n';
            const targetPath = path.join(
              expandHome(rulesCfg.path, homeDir),
              `${rule.id}${rulesCfg.extension}`,
            );
            operations.push({
              kind: 'write-file',
              adapterId: spec.id,
              targetPath,
              content,
              managedId: `${spec.id}:rule:${rule.id}`,
            });
          }
        }
      } else if (rulesForTarget.length > 0) {
        diagnostics.push({
          adapterId: spec.id,
          severity: 'skipped',
          feature: 'rules',
          message: `Adapter '${spec.id}' does not define a rules target (${rulesForTarget.length} rule(s) skipped).`,
        });
      }

      // 2. Skills
      const skillsForTarget = filterByTargetAndOs(ir.skills, spec.id, platform);
      if (spec.targets.skills) {
        for (const skill of skillsForTarget) {
          const targetDir = expandHome(
            interpolateTemplate(spec.targets.skills.path, { name: skill.name }),
            homeDir,
          );
          const normalizedSkillMd = ensureSkillFrontmatter(skill);
          operations.push({
            kind: 'copy-dir',
            adapterId: spec.id,
            sourceDir: skill.dirPath,
            targetDir,
            managedId: `${spec.id}:skill:${skill.name}`,
            fileOverrides: {
              'SKILL.md': normalizedSkillMd,
            },
          });
        }
      } else if (skillsForTarget.length > 0) {
        diagnostics.push({
          adapterId: spec.id,
          severity: 'skipped',
          feature: 'skills',
          message: `Adapter '${spec.id}' does not define a skills target (${skillsForTarget.length} skill(s) skipped).`,
        });
      }

      // 3. Commands
      const cmdsForTarget = filterByTargetAndOs(ir.commands, spec.id, platform);
      if (spec.targets.commands) {
        const cmdCfg = spec.targets.commands;
        for (const cmd of cmdsForTarget) {
          const targetPath = expandHome(
            interpolateTemplate(cmdCfg.path, { name: cmd.name }),
            homeDir,
          );
          let content: string;
          if (cmdCfg.format === 'toml') {
            const prompt = convertCommandArgsPlaceholder(cmd.body, 'gemini');
            content =
              TOML.stringify({
                description: cmd.description,
                prompt,
              }) + '\n';
          } else {
            const body = cmd.body.replace(/\$ARGUMENTS|\{\{args\}\}/g, cmdCfg.argPlaceholder);
            content = renderMarkdownWithFrontmatter(
              {
                description: cmd.description,
                ...(cmd.argumentHint ? { 'argument-hint': cmd.argumentHint } : {}),
              },
              body,
            );
          }
          operations.push({
            kind: 'write-file',
            adapterId: spec.id,
            targetPath,
            content,
            managedId: `${spec.id}:command:${cmd.name}`,
          });
        }
      } else if (cmdsForTarget.length > 0) {
        diagnostics.push({
          adapterId: spec.id,
          severity: 'skipped',
          feature: 'commands',
          message: `Adapter '${spec.id}' does not support slash commands (${cmdsForTarget.length} command(s) skipped).`,
        });
      }

      // 4. Subagents
      const subagentsForTarget = filterByTargetAndOs(ir.subagents, spec.id, platform);
      if (spec.targets.subagents) {
        const subCfg = spec.targets.subagents;
        for (const sub of subagentsForTarget) {
          const targetPath = expandHome(
            interpolateTemplate(subCfg.path, { name: sub.name }),
            homeDir,
          );
          const mappedTools: string[] = [];
          for (const t of sub.tools) {
            const mapped = subCfg.toolMap?.[t];
            if (Array.isArray(mapped)) mappedTools.push(...mapped);
            else if (typeof mapped === 'string') mappedTools.push(mapped);
            else mappedTools.push(t);
          }
          const content = renderMarkdownWithFrontmatter(
            {
              name: sub.name,
              description: sub.description,
              ...(mappedTools.length > 0 ? { tools: [...new Set(mappedTools)] } : {}),
              ...(sub.model ? { model: sub.model } : {}),
              ...(subCfg.extraFrontmatter ?? {}),
            },
            sub.systemPrompt,
          );
          operations.push({
            kind: 'write-file',
            adapterId: spec.id,
            targetPath,
            content,
            managedId: `${spec.id}:subagent:${sub.name}`,
          });
        }
      } else if (subagentsForTarget.length > 0) {
        diagnostics.push({
          adapterId: spec.id,
          severity: 'skipped',
          feature: 'subagents',
          message: `Adapter '${spec.id}' does not support subagents (${subagentsForTarget.length} subagent(s) skipped).`,
        });
      }

      // 5. MCP
      const mcpEntries = Object.entries(ir.mcp).filter(
        ([, srv]) =>
          filterByTargetAndOs([srv], spec.id, platform).length > 0 && !srv.disabled,
      );
      if (spec.targets.mcp && mcpEntries.length > 0) {
        const mcpCfg = spec.targets.mcp;
        const managedPaths: Record<string, unknown> = {};
        const wrapCfg = mcpCfg.windowsCommandWrapper;
        const shouldWrap =
          (wrapCfg?.enabled ?? ir.manifest.options.windowsWrapNpx) && platform === 'windows';

        for (const [name, rawSrv] of mcpEntries) {
          const srv = ctx.resolveValue(rawSrv);
          if (srv.transport === 'sse' && mcpCfg.rejectLegacySse) {
            diagnostics.push({
              adapterId: spec.id,
              severity: 'warning',
              feature: 'mcp',
              itemName: name,
              message: `Skipped MCP server '${name}': adapter '${spec.id}' rejects legacy SSE transport.`,
            });
            continue;
          }

          if (srv.transport === 'stdio' && srv.command) {
            const wrapped = wrapWindowsStdioCommand(
              srv.command,
              srv.args,
              shouldWrap,
              platform,
              wrapCfg?.commands,
            );
            const entry: Record<string, unknown> = {
              ...(mcpCfg.includeTypeField ? { type: mcpCfg.stdioTypeValue } : {}),
              command: wrapped.command,
              ...(wrapped.args.length > 0 ? { args: wrapped.args } : {}),
              ...(Object.keys(srv.env).length > 0 ? { env: srv.env } : {}),
              ...(srv.cwd ? { cwd: expandHome(srv.cwd, homeDir) } : {}),
            };
            managedPaths[toJsonPointer([mcpCfg.rootKey, name])] = entry;
          } else if (srv.url) {
            const headers: Record<string, string> = { ...srv.headers };
            if (srv.bearerTokenSecret && !headers.Authorization) {
              headers.Authorization = `Bearer ${ctx.resolveString(`\${secret:${srv.bearerTokenSecret}}`)}`;
            }
            const entry: Record<string, unknown> = {
              ...(mcpCfg.includeTypeField
                ? { type: srv.transport === 'sse' ? mcpCfg.sseTypeValue : mcpCfg.httpTypeValue }
                : {}),
              [mcpCfg.httpUrlKey]: srv.url,
              ...(Object.keys(headers).length > 0 ? { [mcpCfg.headersKey]: headers } : {}),
            };
            managedPaths[toJsonPointer([mcpCfg.rootKey, name])] = entry;
          }
        }

        if (Object.keys(managedPaths).length > 0) {
          operations.push({
            kind: 'merge-structured',
            adapterId: spec.id,
            targetPath: expandHome(mcpCfg.path, homeDir),
            format: mcpCfg.format,
            managedPaths,
            managedId: `${spec.id}:mcp`,
          });
        }
      } else if (!spec.targets.mcp && mcpEntries.length > 0) {
        diagnostics.push({
          adapterId: spec.id,
          severity: 'skipped',
          feature: 'mcp',
          message: `Adapter '${spec.id}' does not define an MCP target (${mcpEntries.length} server(s) skipped).`,
        });
      }

      // 6. Hooks (not supported generically in declarative YAML — use plugin-js for complex hooks)
      const hooksForTarget = filterByTargetAndOs(ir.hooks, spec.id, platform).filter(
        (h) => h.enabled,
      );
      if (hooksForTarget.length > 0) {
        diagnostics.push({
          adapterId: spec.id,
          severity: 'skipped',
          feature: 'hooks',
          message: `Declarative YAML adapter '${spec.id}' does not compile hooks (${hooksForTarget.length} hook(s) skipped; use a .adapter.mjs plugin if hooks are needed).`,
        });
      }

      // 7. Overrides
      const rawOverrides = ir.overrides[spec.id];
      if (spec.targets.overrides && rawOverrides && Object.keys(rawOverrides).length > 0) {
        const resolvedOverrides = ctx.resolveValue(rawOverrides);
        operations.push({
          kind: 'merge-structured',
          adapterId: spec.id,
          targetPath: expandHome(spec.targets.overrides.path, homeDir),
          format: spec.targets.overrides.format,
          managedPaths: flattenOverridesToManagedPaths(resolvedOverrides),
          managedId: `${spec.id}:overrides`,
        });
      }

      return {
        adapterId: spec.id,
        operations,
        diagnostics,
      };
    },
  };
}
