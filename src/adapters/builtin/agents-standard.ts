import fs from 'node:fs/promises';
import path from 'node:path';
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
import { expandHome, fileExists } from '../../core/paths';
import {
  createEmptyFragments,
  detectPathsExist,
  ensureSkillFrontmatter,
  filterByTargetAndOs,
  joinRulesMarkdown,
  readSkillsFromDir,
} from '../helpers';

const ADAPTER_ID = 'agents-standard';

export const agentsStandardAdapter: AgentAdapter = {
  id: ADAPTER_ID,
  displayName: 'Open Agents Standard (~/.agents)',
  source: 'builtin',
  capabilities: {
    rules: true,
    skills: true,
    commands: false,
    subagents: false,
    mcp: false,
    hooks: false,
    overrides: false,
  },

  async detect(ctx: RuntimeContext) {
    return detectPathsExist(['~/.agents'], ctx.homeDir);
  },

  async compile(ir: CanonicalHarness, ctx: CompileContext): Promise<CompileOutput> {
    const operations: FileOperation[] = [];
    const diagnostics: CompatibilityDiagnostic[] = [];
    const { homeDir, platform } = ctx.runtime;
    const rootDir = expandHome('~/.agents', homeDir);

    // Rules -> ~/.agents/AGENTS.md (always_on only)
    const rules = filterByTargetAndOs(ir.rules, ADAPTER_ID, platform).filter((r) => r.enabled);
    const alwaysOn = rules.filter((r) => r.trigger === 'always_on');
    for (const skipped of rules.filter((r) => r.trigger !== 'always_on')) {
      diagnostics.push({
        adapterId: ADAPTER_ID,
        severity: 'skipped',
        feature: 'rules',
        itemName: skipped.id,
        message: `Rule '${skipped.id}' (${skipped.trigger}) skipped; ~/.agents/AGENTS.md only supports always_on rules.`,
      });
    }
    const combined = joinRulesMarkdown(alwaysOn, ir.manifest.options.defaultRuleJoinSeparator);
    if (combined) {
      operations.push({
        kind: 'write-file',
        adapterId: ADAPTER_ID,
        targetPath: path.join(rootDir, 'AGENTS.md'),
        content: combined,
        managedId: `${ADAPTER_ID}:rules:AGENTS.md`,
      });
    }

    // Skills -> ~/.agents/skills/<name>/
    const skills = filterByTargetAndOs(ir.skills, ADAPTER_ID, platform);
    for (const skill of skills) {
      operations.push({
        kind: 'copy-dir',
        adapterId: ADAPTER_ID,
        sourceDir: skill.dirPath,
        targetDir: path.join(rootDir, 'skills', skill.name),
        managedId: `${ADAPTER_ID}:skill:${skill.name}`,
        fileOverrides: {
          'SKILL.md': ensureSkillFrontmatter(skill),
        },
      });
    }

    // Report unsupported features cleanly
    const cmds = filterByTargetAndOs(ir.commands, ADAPTER_ID, platform);
    if (cmds.length > 0) {
      diagnostics.push({
        adapterId: ADAPTER_ID,
        severity: 'skipped',
        feature: 'commands',
        message: `Open .agents/ standard does not define slash commands (${cmds.length} skipped).`,
      });
    }
    const subs = filterByTargetAndOs(ir.subagents, ADAPTER_ID, platform);
    if (subs.length > 0) {
      diagnostics.push({
        adapterId: ADAPTER_ID,
        severity: 'skipped',
        feature: 'subagents',
        message: `Open .agents/ standard does not define subagents (${subs.length} skipped).`,
      });
    }
    const activeMcps = Object.values(ir.mcp).filter(
      (m) => !m.disabled && filterByTargetAndOs([m], ADAPTER_ID, platform).length > 0,
    );
    if (activeMcps.length > 0) {
      diagnostics.push({
        adapterId: ADAPTER_ID,
        severity: 'info',
        feature: 'mcp',
        message: `Open .agents/ standard does not store MCP configs (${activeMcps.length} configured per-agent instead).`,
      });
    }

    return { adapterId: ADAPTER_ID, operations, diagnostics };
  },

  async importExisting(ctx: ImportContext): Promise<ImportedFragments> {
    const fragments = createEmptyFragments(ADAPTER_ID);
    const rootDir = expandHome('~/.agents', ctx.runtime.homeDir);

    const agentsMd = path.join(rootDir, 'AGENTS.md');
    if (await fileExists(agentsMd)) {
      const content = (await fs.readFile(agentsMd, 'utf8')).trim();
      if (content) {
        fragments.rules.push({
          id: 'agents-standard-core',
          title: 'Imported AGENTS.md (~/.agents)',
          trigger: 'always_on',
          content,
        });
      }
    }

    fragments.skills.push(...(await readSkillsFromDir(path.join(rootDir, 'skills'))));
    return fragments;
  },
};
