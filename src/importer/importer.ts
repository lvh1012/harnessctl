import fs from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import type { AgentAdapter, ImportedFragments } from '../types/adapter';
import type {
  HookSpec,
  McpServer,
  SecretSpec,
} from '../types/canonical';
import type { RuntimeContext } from '../types/os';
import {
  ensureDir,
  fileExists,
  sha256,
  walkFilesRecursive,
} from '../core/paths';
import { scrubObjectSecrets } from '../core/secret-guard';
import {
  readLocalSecretsEnv,
  writeLocalSecretsEnv,
} from '../core/secret-resolver';
import { stableStringify } from '../core/smart-merge';
import { renderMarkdownWithFrontmatter } from '../adapters/helpers';

export interface ImportOptions {
  repoPath: string;
  adapters: AgentAdapter[];
  runtime: RuntimeContext;
  dryRun?: boolean;
}

export interface ImportSummary {
  dryRun: boolean;
  scannedAdapters: string[];
  rules: Array<{ id: string; source: string }>;
  skills: Array<{ name: string; source: string }>;
  commands: Array<{ name: string; source: string }>;
  subagents: Array<{ name: string; source: string }>;
  mcpServers: Array<{ name: string; source: string }>;
  hooks: Array<{ id: string; source: string }>;
  overrides: string[];
  scrubbedSecretKeys: string[];
  notes: string[];
}

async function copyDirRecursive(srcDir: string, destDir: string): Promise<void> {
  const files = await walkFilesRecursive(srcDir);
  for (const file of files) {
    const rel = path.relative(srcDir, file);
    const target = path.join(destDir, rel);
    await ensureDir(path.dirname(target));
    await fs.copyFile(file, target);
  }
}

async function readYamlOrDefault<T>(filePath: string, fallback: T): Promise<T> {
  if (!(await fileExists(filePath))) return fallback;
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return (YAML.parse(raw) as T) ?? fallback;
  } catch {
    return fallback;
  }
}

export async function runImport(options: ImportOptions): Promise<ImportSummary> {
  const { repoPath, adapters, runtime, dryRun = false } = options;

  const summary: ImportSummary = {
    dryRun,
    scannedAdapters: [],
    rules: [],
    skills: [],
    commands: [],
    subagents: [],
    mcpServers: [],
    hooks: [],
    overrides: [],
    scrubbedSecretKeys: [],
    notes: [],
  };

  const fragmentsList: ImportedFragments[] = [];
  for (const adapter of adapters) {
    if (!adapter.importExisting) continue;
    summary.scannedAdapters.push(adapter.id);
    const frags = await adapter.importExisting({ runtime });
    fragmentsList.push(frags);
    summary.notes.push(...frags.notes);
  }

  // Deduplication state
  const seenRuleContentHashes = new Set<string>();
  const collectedRules: Array<ImportedFragments['rules'][number] & { source: string }> = [];

  const collectedSkills = new Map<
    string,
    ImportedFragments['skills'][number] & { source: string }
  >();
  const collectedCommands = new Map<
    string,
    ImportedFragments['commands'][number] & { source: string }
  >();
  const collectedSubagents = new Map<
    string,
    ImportedFragments['subagents'][number] & { source: string }
  >();
  const collectedMcp: Record<string, { server: McpServer; source: string }> = {};
  const collectedHooks: Array<{ hook: HookSpec; source: string }> = [];
  const collectedOverrides: Record<string, Record<string, unknown>> = {};

  for (const frag of fragmentsList) {
    // 1. Rules (dedupe identical content across agents)
    for (const rule of frag.rules) {
      const hash = sha256(rule.content.trim());
      if (seenRuleContentHashes.has(hash)) {
        summary.notes.push(`Deduplicated identical rule '${rule.id}' from ${frag.sourceAdapterId}.`);
        continue;
      }
      seenRuleContentHashes.add(hash);
      collectedRules.push({ ...rule, source: frag.sourceAdapterId });
    }

    // 2. Skills
    for (const skill of frag.skills) {
      const existing = collectedSkills.get(skill.name);
      if (!existing) {
        collectedSkills.set(skill.name, { ...skill, source: frag.sourceAdapterId });
      } else if (sha256(existing.skillMdContent.trim()) === sha256(skill.skillMdContent.trim())) {
        summary.notes.push(
          `Deduplicated identical skill '${skill.name}' (already found in ${existing.source}).`,
        );
      } else {
        const disambiguated = `${frag.sourceAdapterId}-${skill.name}`;
        collectedSkills.set(disambiguated, {
          ...skill,
          name: disambiguated,
          source: frag.sourceAdapterId,
        });
        summary.notes.push(
          `Skill '${skill.name}' differed between ${existing.source} and ${frag.sourceAdapterId}; imported as '${disambiguated}'.`,
        );
      }
    }

    // 3. Commands
    for (const cmd of frag.commands) {
      const existing = collectedCommands.get(cmd.name);
      if (!existing) {
        collectedCommands.set(cmd.name, { ...cmd, source: frag.sourceAdapterId });
      } else if (sha256(existing.body.trim()) !== sha256(cmd.body.trim())) {
        const disambiguated = `${frag.sourceAdapterId}-${cmd.name}`;
        collectedCommands.set(disambiguated, {
          ...cmd,
          name: disambiguated,
          source: frag.sourceAdapterId,
        });
      }
    }

    // 4. Subagents
    for (const sub of frag.subagents) {
      const existing = collectedSubagents.get(sub.name);
      if (!existing) {
        collectedSubagents.set(sub.name, { ...sub, source: frag.sourceAdapterId });
      } else if (sha256(existing.systemPrompt.trim()) !== sha256(sub.systemPrompt.trim())) {
        const disambiguated = `${frag.sourceAdapterId}-${sub.name}`;
        collectedSubagents.set(disambiguated, {
          ...sub,
          name: disambiguated,
          source: frag.sourceAdapterId,
        });
      }
    }

    // 5. MCP servers
    for (const [name, server] of Object.entries(frag.mcp)) {
      const existing = collectedMcp[name];
      if (!existing) {
        collectedMcp[name] = { server, source: frag.sourceAdapterId };
      } else if (stableStringify(existing.server) === stableStringify(server)) {
        summary.notes.push(
          `Deduplicated identical MCP server '${name}' from ${frag.sourceAdapterId}.`,
        );
      } else {
        const disambiguated = `${frag.sourceAdapterId}-${name}`;
        collectedMcp[disambiguated] = { server, source: frag.sourceAdapterId };
        summary.notes.push(
          `MCP server '${name}' differed between ${existing.source} and ${frag.sourceAdapterId}; imported as '${disambiguated}'.`,
        );
      }
    }

    // 6. Hooks
    for (const hook of frag.hooks) {
      collectedHooks.push({ hook, source: frag.sourceAdapterId });
    }

    // 7. Overrides
    if (Object.keys(frag.overrides).length > 0) {
      collectedOverrides[frag.sourceAdapterId] = frag.overrides;
    }
  }

  // Scrub secrets from all structured fragments BEFORE writing anything to SSOT!
  const allExtractedSecrets: Record<string, string> = {};
  const allSecretSpecs = new Map<string, SecretSpec>();

  const scrubbedMcpServers: Record<string, McpServer> = {};
  for (const [name, { server, source }] of Object.entries(collectedMcp)) {
    const res = scrubObjectSecrets(server, ['MCP', name]);
    scrubbedMcpServers[name] = res.scrubbed;
    Object.assign(allExtractedSecrets, res.extractedSecrets);
    for (const s of res.secretSpecs) allSecretSpecs.set(s.key, s);
    summary.mcpServers.push({ name, source });
  }

  const scrubbedHooks: HookSpec[] = [];
  for (const { hook, source } of collectedHooks) {
    const res = scrubObjectSecrets(hook, ['HOOK', hook.id]);
    scrubbedHooks.push(res.scrubbed);
    Object.assign(allExtractedSecrets, res.extractedSecrets);
    for (const s of res.secretSpecs) allSecretSpecs.set(s.key, s);
    summary.hooks.push({ id: hook.id, source });
  }

  const scrubbedOverrides: Record<string, Record<string, unknown>> = {};
  for (const [agentId, ov] of Object.entries(collectedOverrides)) {
    const res = scrubObjectSecrets(ov, [agentId]);
    scrubbedOverrides[agentId] = res.scrubbed;
    Object.assign(allExtractedSecrets, res.extractedSecrets);
    for (const s of res.secretSpecs) allSecretSpecs.set(s.key, s);
    summary.overrides.push(agentId);
  }

  summary.rules = collectedRules.map((r) => ({ id: r.id, source: r.source }));
  summary.skills = [...collectedSkills.values()].map((s) => ({ name: s.name, source: s.source }));
  summary.commands = [...collectedCommands.values()].map((c) => ({
    name: c.name,
    source: c.source,
  }));
  summary.subagents = [...collectedSubagents.values()].map((s) => ({
    name: s.name,
    source: s.source,
  }));
  summary.scrubbedSecretKeys = Object.keys(allExtractedSecrets).sort();

  if (dryRun) {
    return summary;
  }

  // Write imported assets into SSOT repo
  // Rules
  if (collectedRules.length > 0) {
    const rulesDir = path.join(repoPath, 'rules');
    await ensureDir(rulesDir);
    for (let i = 0; i < collectedRules.length; i++) {
      const rule = collectedRules[i]!;
      const fm: Record<string, unknown> = {
        title: rule.title,
        trigger: rule.trigger ?? 'always_on',
        order: (i + 1) * 10,
      };
      if (rule.description) fm.description = rule.description;
      if (rule.globs && rule.globs.length > 0) fm.globs = rule.globs;
      await fs.writeFile(
        path.join(rulesDir, `${rule.id}.md`),
        renderMarkdownWithFrontmatter(fm, rule.content),
        'utf8',
      );
    }
  }

  // Skills
  if (collectedSkills.size > 0) {
    const skillsDir = path.join(repoPath, 'skills');
    await ensureDir(skillsDir);
    for (const skill of collectedSkills.values()) {
      await copyDirRecursive(skill.sourceDir, path.join(skillsDir, skill.name));
    }
  }

  // Commands
  if (collectedCommands.size > 0) {
    const cmdsDir = path.join(repoPath, 'commands');
    await ensureDir(cmdsDir);
    for (const cmd of collectedCommands.values()) {
      await fs.writeFile(
        path.join(cmdsDir, `${cmd.name}.md`),
        renderMarkdownWithFrontmatter(
          {
            name: cmd.name,
            description: cmd.description,
            ...(cmd.argumentHint ? { argumentHint: cmd.argumentHint } : {}),
          },
          cmd.body,
        ),
        'utf8',
      );
    }
  }

  // Subagents
  if (collectedSubagents.size > 0) {
    const subDir = path.join(repoPath, 'subagents');
    await ensureDir(subDir);
    for (const sub of collectedSubagents.values()) {
      await fs.writeFile(
        path.join(subDir, `${sub.name}.md`),
        renderMarkdownWithFrontmatter(
          {
            name: sub.name,
            description: sub.description,
            tools: sub.tools,
            ...(sub.model ? { model: sub.model } : {}),
          },
          sub.systemPrompt,
        ),
        'utf8',
      );
    }
  }

  // MCP servers (merge with existing mcp.yaml)
  if (Object.keys(scrubbedMcpServers).length > 0) {
    const mcpPath = path.join(repoPath, 'mcp.yaml');
    const existing = await readYamlOrDefault<{ servers?: Record<string, unknown> }>(mcpPath, {});
    const mergedServers = {
      ...(existing.servers ?? {}),
      ...scrubbedMcpServers,
    };
    await fs.writeFile(mcpPath, YAML.stringify({ servers: mergedServers }), 'utf8');
  }

  // Hooks (merge with existing hooks.yaml)
  if (scrubbedHooks.length > 0) {
    const hooksPath = path.join(repoPath, 'hooks.yaml');
    const existing = await readYamlOrDefault<{ hooks?: HookSpec[] }>(hooksPath, {});
    const byId = new Map<string, HookSpec>();
    for (const h of existing.hooks ?? []) byId.set(h.id, h);
    for (const h of scrubbedHooks) byId.set(h.id, h);
    await fs.writeFile(hooksPath, YAML.stringify({ hooks: [...byId.values()] }), 'utf8');
  }

  // Overrides
  if (Object.keys(scrubbedOverrides).length > 0) {
    const overridesDir = path.join(repoPath, 'overrides');
    await ensureDir(overridesDir);
    for (const [agentId, ov] of Object.entries(scrubbedOverrides)) {
      const ovPath = path.join(overridesDir, `${agentId}.yaml`);
      const existing = await readYamlOrDefault<Record<string, unknown>>(ovPath, {});
      await fs.writeFile(ovPath, YAML.stringify({ ...existing, ...ov }), 'utf8');
    }
  }

  // Secrets metadata -> secrets.yaml, raw values -> local ~/.harnessctl/secrets.env ONLY
  if (Object.keys(allExtractedSecrets).length > 0) {
    const secretsYamlPath = path.join(repoPath, 'secrets.yaml');
    const existingYaml = await readYamlOrDefault<{ secrets?: SecretSpec[] }>(secretsYamlPath, {});
    const specByKey = new Map<string, SecretSpec>();
    for (const s of existingYaml.secrets ?? []) specByKey.set(s.key, s);
    for (const s of allSecretSpecs.values()) {
      if (!specByKey.has(s.key)) specByKey.set(s.key, s);
    }
    await fs.writeFile(
      secretsYamlPath,
      YAML.stringify({ secrets: [...specByKey.values()] }),
      'utf8',
    );

    const existingLocal = await readLocalSecretsEnv(runtime.homeDir);
    await writeLocalSecretsEnv(
      runtime.homeDir,
      { ...existingLocal, ...allExtractedSecrets },
      runtime.platform,
    );
  }

  return summary;
}
