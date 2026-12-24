import fs from 'node:fs/promises';
import path from 'node:path';
import matter from 'gray-matter';
import YAML from 'yaml';
import type {
  AgentDetectionResult,
  ImportedFragments,
} from '../types/adapter';
import type {
  AbstractTool,
  McpServer,
  RuleItem,
  SkillItem,
} from '../types/canonical';
import type { Platform } from '../types/os';
import { expandHome, fileExists, isDirectory } from '../core/paths';
import { toJsonPointer } from '../core/smart-merge';

export function filterByTargetAndOs<T extends { targets?: string[]; os?: Platform[] }>(
  items: T[],
  adapterId: string,
  platform: Platform,
): T[] {
  return items.filter((item) => {
    if (item.targets && item.targets.length > 0 && !item.targets.includes(adapterId)) {
      return false;
    }
    if (item.os && item.os.length > 0 && !item.os.includes(platform)) {
      return false;
    }
    return true;
  });
}

export function renderMarkdownWithFrontmatter(
  frontmatter: Record<string, unknown>,
  body: string,
): string {
  const cleanFm: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(frontmatter)) {
    if (v !== undefined) cleanFm[k] = v;
  }
  const trimmedBody = body.trim();
  if (Object.keys(cleanFm).length === 0) {
    return trimmedBody + '\n';
  }
  const yamlBlock = YAML.stringify(cleanFm).trimEnd();
  return `---\n${yamlBlock}\n---\n\n${trimmedBody}\n`;
}

export function joinRulesMarkdown(rules: RuleItem[], separator = '\n\n---\n\n'): string {
  const sections = rules
    .filter((r) => r.enabled)
    .map((r) => r.content.trim())
    .filter(Boolean);
  if (sections.length === 0) return '';
  return sections.join(separator) + '\n';
}

export function ensureSkillFrontmatter(skill: SkillItem): string {
  const fm: Record<string, unknown> = {
    ...skill.frontmatter,
    name: skill.name,
    description: skill.description || `Skill ${skill.name}`,
  };
  delete fm.targets;
  return renderMarkdownWithFrontmatter(fm, skill.body);
}

export function wrapWindowsStdioCommand(
  command: string,
  args: string[],
  enabled: boolean,
  platform: Platform,
  commandsToWrap: string[] = ['npx', 'pnpm', 'npm'],
): { command: string; args: string[] } {
  if (!enabled || platform !== 'windows') {
    return { command, args };
  }
  const lower = path.basename(command).toLowerCase().replace(/\.(cmd|exe|bat)$/i, '');
  if (commandsToWrap.includes(lower)) {
    return {
      command: 'cmd',
      args: ['/c', command, ...args],
    };
  }
  return { command, args };
}

export function mapAbstractToolsForClaude(tools: AbstractTool[]): string[] {
  if (tools.includes('all')) {
    return ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash', 'WebSearch', 'WebFetch'];
  }
  const out = new Set<string>();
  for (const t of tools) {
    if (t === 'read') {
      out.add('Read');
      out.add('Glob');
      out.add('Grep');
    } else if (t === 'edit') {
      out.add('Edit');
    } else if (t === 'write') {
      out.add('Write');
    } else if (t === 'shell') {
      out.add('Bash');
    } else if (t === 'search_web') {
      out.add('WebSearch');
      out.add('WebFetch');
    }
  }
  return [...out];
}

export function mapAbstractToolsForAntigravity(tools: AbstractTool[]): string[] {
  if (tools.includes('all')) {
    return ['read_file', 'edit_file', 'write_file', 'run_command', 'manage_task', 'search_web'];
  }
  const out = new Set<string>();
  for (const t of tools) {
    if (t === 'read') out.add('read_file');
    else if (t === 'edit') out.add('edit_file');
    else if (t === 'write') out.add('write_file');
    else if (t === 'shell') {
      out.add('run_command');
      out.add('manage_task');
    } else if (t === 'search_web') {
      out.add('search_web');
    }
  }
  return [...out];
}

export function mapAbstractHookMatcher(
  matcher: string,
  target: 'claude-code' | 'antigravity' | 'codex' | 'gemini-cli',
): string {
  const m = matcher.trim();
  if (!m || m === 'all' || m === '*') {
    return '*';
  }
  const table: Record<string, Record<string, string>> = {
    'claude-code': {
      shell: 'Bash',
      read: 'Read|Glob|Grep',
      edit: 'Edit|MultiEdit',
      write: 'Write',
      search_web: 'WebSearch|WebFetch',
    },
    antigravity: {
      shell: 'run_command',
      read: 'read_file',
      edit: 'edit_file',
      write: 'write_file',
      search_web: 'search_web',
    },
    codex: {
      shell: 'shell',
      read: 'read_file',
      edit: 'apply_patch',
      write: 'write_file',
      search_web: 'web_search',
    },
    'gemini-cli': {
      shell: 'run_shell_command',
      read: 'read_file',
      edit: 'replace',
      write: 'write_file',
      search_web: 'google_web_search',
    },
  };
  return table[target]?.[m.toLowerCase()] ?? m;
}

export function convertCommandArgsPlaceholder(
  body: string,
  style: 'claude' | 'gemini' | 'skill',
): string {
  if (style === 'gemini') {
    return body.replace(/\$ARGUMENTS\b/g, '{{args}}').replace(/\$1\b/g, '{{args}}');
  }
  if (style === 'skill') {
    return body
      .replace(/\$ARGUMENTS\b/g, 'what the user asked for')
      .replace(/\{\{args\}\}/g, 'what the user asked for')
      .replace(/\$1\b/g, 'the primary target specified by the user');
  }
  return body.replace(/\{\{args\}\}/g, '$ARGUMENTS');
}

export function flattenOverridesToManagedPaths(
  overrides: Record<string, unknown> | undefined,
  prefixSegments: string[] = [],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!overrides) return out;
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) {
      out[toJsonPointer([...prefixSegments, key])] = value;
    }
  }
  return out;
}

export async function detectPathsExist(
  paths: string[],
  homeDir: string,
): Promise<AgentDetectionResult> {
  const detectedPaths: string[] = [];
  for (const p of paths) {
    const resolved = expandHome(p, homeDir);
    if (await fileExists(resolved)) {
      detectedPaths.push(resolved);
    }
  }
  return {
    installed: detectedPaths.length > 0,
    detectedPaths,
  };
}

export async function readJsonSafe(filePath: string): Promise<Record<string, unknown> | null> {
  if (!(await fileExists(filePath))) return null;
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export async function readSkillsFromDir(
  skillsDir: string,
): Promise<ImportedFragments['skills']> {
  const result: ImportedFragments['skills'] = [];
  if (!(await isDirectory(skillsDir))) return result;

  const entries = (await fs.readdir(skillsDir, { withFileTypes: true }))
    .filter((e) => e.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const dir = path.join(skillsDir, entry.name);
    const skillMdPath = path.join(dir, 'SKILL.md');
    if (!(await fileExists(skillMdPath))) continue;
    const raw = await fs.readFile(skillMdPath, 'utf8');
    const parsed = matter(raw);
    const fm = parsed.data as Record<string, unknown>;
    const description =
      typeof fm.description === 'string' && fm.description.trim()
        ? fm.description.trim()
        : parsed.content.trim().split(/\r?\n/).find((l) => l.trim() && !l.startsWith('#'))?.slice(0, 180) ??
          `Imported skill ${entry.name}`;
    result.push({
      name: entry.name,
      description,
      sourceDir: dir,
      skillMdContent: raw,
    });
  }
  return result;
}

export async function readMarkdownRulesFromDir(
  rulesDir: string,
  idPrefix: string,
): Promise<ImportedFragments['rules']> {
  const result: ImportedFragments['rules'] = [];
  if (!(await isDirectory(rulesDir))) return result;

  const entries = (await fs.readdir(rulesDir, { withFileTypes: true }))
    .filter((e) => e.isFile() && e.name.endsWith('.md'))
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const raw = await fs.readFile(path.join(rulesDir, entry.name), 'utf8');
    const parsed = matter(raw);
    const fm = parsed.data as Record<string, unknown>;
    const stem = entry.name.replace(/(\.instructions)?\.md$/i, '');
    const id = `${idPrefix}-${stem}`.toLowerCase().replace(/[^a-z0-9-_]+/g, '-');
    const triggerRaw = typeof fm.trigger === 'string' ? fm.trigger : 'always_on';
    const trigger: RuleItem['trigger'] =
      triggerRaw === 'glob' || triggerRaw === 'model_decision' || triggerRaw === 'manual'
        ? triggerRaw
        : 'always_on';
    const globsRaw = fm.globs ?? fm.paths ?? fm.applyTo;
    const globs = Array.isArray(globsRaw)
      ? globsRaw.map(String)
      : typeof globsRaw === 'string'
        ? globsRaw.split(',').map((s) => s.trim()).filter(Boolean)
        : [];
    result.push({
      id,
      title: typeof fm.title === 'string' ? fm.title : stem,
      description: typeof fm.description === 'string' ? fm.description : undefined,
      trigger,
      globs,
      content: parsed.content.trim(),
    });
  }
  return result;
}

export function normalizeImportedMcpServer(raw: Record<string, unknown>): McpServer | null {
  const disabled = Boolean(raw.disabled);

  if (typeof raw.command === 'string' && raw.command.trim()) {
    const args = Array.isArray(raw.args) ? raw.args.map(String) : [];
    const env: Record<string, string> = {};
    if (raw.env && typeof raw.env === 'object' && !Array.isArray(raw.env)) {
      for (const [k, v] of Object.entries(raw.env as Record<string, unknown>)) {
        if (v !== undefined && v !== null) env[k] = String(v);
      }
    }
    return {
      transport: 'stdio',
      command: raw.command.trim(),
      args,
      env,
      cwd: typeof raw.cwd === 'string' ? raw.cwd : undefined,
      headers: {},
      disabled,
    };
  }

  const rawUrl =
    typeof raw.httpUrl === 'string'
      ? raw.httpUrl
      : typeof raw.url === 'string'
        ? raw.url
        : typeof raw.serverUrl === 'string'
          ? raw.serverUrl
          : undefined;

  if (rawUrl && rawUrl.trim()) {
    const isSse =
      raw.type === 'sse' ||
      (typeof raw.url === 'string' && !raw.httpUrl && rawUrl.endsWith('/sse'));
    const headers: Record<string, string> = {};
    const rawHeaders = raw.headers ?? raw.http_headers;
    if (rawHeaders && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)) {
      for (const [k, v] of Object.entries(rawHeaders as Record<string, unknown>)) {
        if (v !== undefined && v !== null) headers[k] = String(v);
      }
    }
    const bearerTokenSecret =
      typeof raw.bearer_token_env_var === 'string' ? raw.bearer_token_env_var : undefined;

    return {
      transport: isSse ? 'sse' : 'http',
      url: rawUrl.trim(),
      args: [],
      env: {},
      headers,
      bearerTokenSecret,
      disabled,
    };
  }

  return null;
}

export function createEmptyFragments(sourceAdapterId: string): ImportedFragments {
  return {
    sourceAdapterId,
    rules: [],
    skills: [],
    commands: [],
    subagents: [],
    mcp: {},
    hooks: [],
    overrides: {},
    notes: [],
  };
}
