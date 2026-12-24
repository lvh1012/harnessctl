import { z } from 'zod';
import type {
  CanonicalHarness,
  CommandItem,
  HookSpec,
  McpServer,
  RuleItem,
  SkillItem,
  SubagentItem,
} from './canonical';
import type { RuntimeContext } from './os';

export type StructuredFormat = 'json' | 'jsonc' | 'toml' | 'yaml';

export const AdapterCapabilitiesSchema = z.object({
  rules: z.boolean().default(false),
  skills: z.boolean().default(false),
  commands: z.boolean().default(false),
  subagents: z.boolean().default(false),
  mcp: z.boolean().default(false),
  hooks: z.boolean().default(false),
  overrides: z.boolean().default(false),
});
export type AdapterCapabilities = z.infer<typeof AdapterCapabilitiesSchema>;

export interface AgentDetectionResult {
  installed: boolean;
  detectedPaths: string[];
  reason?: string;
}

export type FileOperation =
  | {
      kind: 'write-file';
      adapterId: string;
      targetPath: string;
      content: string;
      managedId: string;
    }
  | {
      kind: 'copy-dir';
      adapterId: string;
      sourceDir: string;
      targetDir: string;
      managedId: string;
      fileOverrides?: Record<string, string>;
    }
  | {
      kind: 'merge-structured';
      adapterId: string;
      targetPath: string;
      format: StructuredFormat;
      managedPaths: Record<string, unknown>;
      managedId: string;
    };

export type DiagnosticFeature =
  | 'rules'
  | 'skills'
  | 'commands'
  | 'subagents'
  | 'mcp'
  | 'hooks'
  | 'overrides';

export interface CompatibilityDiagnostic {
  adapterId: string;
  severity: 'info' | 'warning' | 'skipped';
  feature: DiagnosticFeature;
  itemName?: string;
  message: string;
}

export interface CompileContext {
  runtime: RuntimeContext;
  resolveString: (input: string) => string;
  resolveValue: <T>(input: T) => T;
}

export interface CompileOutput {
  adapterId: string;
  operations: FileOperation[];
  diagnostics: CompatibilityDiagnostic[];
}

export interface ImportContext {
  runtime: RuntimeContext;
}

export interface ImportedFragments {
  sourceAdapterId: string;
  rules: Array<{
    id: string;
    title: string;
    content: string;
    trigger?: RuleItem['trigger'];
    globs?: string[];
    description?: string;
  }>;
  skills: Array<{
    name: string;
    description: string;
    sourceDir: string;
    skillMdContent: string;
  }>;
  commands: Array<Omit<CommandItem, 'sourcePath'>>;
  subagents: Array<Omit<SubagentItem, 'sourcePath'>>;
  mcp: Record<string, McpServer>;
  hooks: HookSpec[];
  overrides: Record<string, unknown>;
  notes: string[];
}

export interface AgentAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly source: 'builtin' | 'declarative-yaml' | 'plugin-js';
  readonly capabilities: AdapterCapabilities;
  detect(ctx: RuntimeContext): Promise<AgentDetectionResult>;
  compile(ir: CanonicalHarness, ctx: CompileContext): Promise<CompileOutput>;
  importExisting?(ctx: ImportContext): Promise<ImportedFragments>;
}

// Declarative YAML Adapter Schema (stored in <repo>/adapters/*.adapter.yaml)
export const DeclarativeRulesTargetSchema = z.object({
  mode: z.enum(['single-file', 'directory']),
  path: z.string().min(1),
  extension: z.string().default('.md'),
  frontmatter: z.record(z.string(), z.unknown()).optional(),
  joinSeparator: z.string().optional(),
  onlyAlwaysOn: z.boolean().default(true),
});

export const DeclarativeSkillsTargetSchema = z.object({
  mode: z.literal('directory-copy').default('directory-copy'),
  path: z.string().min(1), // e.g. "~/.cursor/skills/{{name}}"
  requireFrontmatter: z.array(z.string()).default(['name', 'description']),
});

export const DeclarativeCommandsTargetSchema = z.object({
  path: z.string().min(1), // e.g. "~/.custom/commands/{{name}}.md"
  format: z.enum(['markdown', 'toml']).default('markdown'),
  argPlaceholder: z.string().default('$ARGUMENTS'),
});

export const DeclarativeSubagentsTargetSchema = z.object({
  path: z.string().min(1), // e.g. "~/.custom/agents/{{name}}.md"
  extraFrontmatter: z.record(z.string(), z.unknown()).optional(),
  toolMap: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
});

export const DeclarativeMcpTargetSchema = z.object({
  path: z.string().min(1),
  format: z.enum(['json', 'jsonc', 'toml', 'yaml']).default('json'),
  rootKey: z.string().default('mcpServers'),
  includeTypeField: z.boolean().default(false),
  stdioTypeValue: z.string().default('stdio'),
  httpTypeValue: z.string().default('http'),
  sseTypeValue: z.string().default('sse'),
  httpUrlKey: z.string().default('url'),
  headersKey: z.string().default('headers'),
  rejectLegacySse: z.boolean().default(false),
  windowsCommandWrapper: z
    .object({
      enabled: z.boolean().default(true),
      commands: z.array(z.string()).default(['npx', 'pnpm', 'npm']),
    })
    .optional(),
});

export const DeclarativeOverridesTargetSchema = z.object({
  path: z.string().min(1),
  format: z.enum(['json', 'jsonc', 'toml', 'yaml']).default('json'),
});

export const DeclarativeAdapterSpecSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/, 'Adapter id must be lowercase kebab-case'),
  displayName: z.string().min(1),
  detect: z
    .object({
      paths: z.array(z.string()).default([]),
      commands: z.array(z.string()).default([]),
    })
    .default({}),
  capabilities: AdapterCapabilitiesSchema.default({}),
  targets: z.object({
    rules: DeclarativeRulesTargetSchema.optional(),
    skills: DeclarativeSkillsTargetSchema.optional(),
    commands: DeclarativeCommandsTargetSchema.optional(),
    subagents: DeclarativeSubagentsTargetSchema.optional(),
    mcp: DeclarativeMcpTargetSchema.optional(),
    overrides: DeclarativeOverridesTargetSchema.optional(),
  }),
});

export type DeclarativeAdapterSpec = z.infer<typeof DeclarativeAdapterSpecSchema>;
