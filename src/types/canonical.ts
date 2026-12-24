import { z } from 'zod';
import { PlatformSchema } from './os';

export const DEFAULT_BUILTIN_TARGETS = [
  'agents-standard',
  'claude-code',
  'codex',
  'antigravity',
  'gemini-cli',
  'copilot',
] as const;

export const HarnessOptionsSchema = z.object({
  antigravityCompileCommandsToSkills: z.boolean().default(true),
  windowsWrapNpx: z.boolean().default(true),
  defaultRuleJoinSeparator: z.string().default('\n\n---\n\n'),
});
export type HarnessOptions = z.infer<typeof HarnessOptionsSchema>;

export const HarnessManifestSchema = z.object({
  schemaVersion: z.number().int().min(1).default(1),
  name: z.string().min(1).default('my-harness'),
  description: z.string().optional(),
  targets: z.array(z.string().min(1)).default([...DEFAULT_BUILTIN_TARGETS]),
  options: HarnessOptionsSchema.default({}),
});
export type HarnessManifest = z.infer<typeof HarnessManifestSchema>;

export const RuleTriggerSchema = z.enum([
  'always_on',
  'glob',
  'model_decision',
  'manual',
]);
export type RuleTrigger = z.infer<typeof RuleTriggerSchema>;

export const RuleFrontmatterSchema = z.object({
  title: z.string().optional(),
  description: z.string().optional(),
  trigger: RuleTriggerSchema.default('always_on'),
  globs: z.union([z.string(), z.array(z.string())]).optional(),
  order: z.number().default(100),
  targets: z.array(z.string()).optional(),
  enabled: z.boolean().default(true),
});
export type RuleFrontmatter = z.infer<typeof RuleFrontmatterSchema>;

export interface RuleItem {
  id: string;
  fileName: string;
  sourcePath: string;
  title: string;
  description?: string;
  trigger: RuleTrigger;
  globs: string[];
  order: number;
  targets?: string[];
  enabled: boolean;
  content: string;
}

export interface SkillItem {
  name: string;
  description: string;
  dirPath: string;
  skillMdPath: string;
  skillMdContent: string;
  body: string;
  frontmatter: Record<string, unknown>;
  extraFiles: string[];
  targets?: string[];
}

export const CommandFrontmatterSchema = z.object({
  name: z.string().optional(),
  description: z.string().default(''),
  argumentHint: z.string().optional(),
  targets: z.array(z.string()).optional(),
});

export interface CommandItem {
  name: string;
  description: string;
  argumentHint?: string;
  body: string;
  sourcePath: string;
  targets?: string[];
}

export const AbstractToolSchema = z.enum([
  'read',
  'edit',
  'write',
  'shell',
  'search_web',
  'all',
]);
export type AbstractTool = z.infer<typeof AbstractToolSchema>;

export const SubagentFrontmatterSchema = z.object({
  name: z.string().optional(),
  description: z.string().default(''),
  tools: z.array(AbstractToolSchema).default(['all']),
  model: z.string().optional(),
  targets: z.array(z.string()).optional(),
});

export interface SubagentItem {
  name: string;
  description: string;
  tools: AbstractTool[];
  model?: string;
  systemPrompt: string;
  sourcePath: string;
  targets?: string[];
}

export const McpTransportSchema = z.enum(['stdio', 'http', 'sse']);
export type McpTransport = z.infer<typeof McpTransportSchema>;

export const McpServerSchema = z
  .object({
    transport: McpTransportSchema.optional(),
    command: z.string().optional(),
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).default({}),
    cwd: z.string().optional(),
    url: z.string().optional(),
    headers: z.record(z.string(), z.string()).default({}),
    bearerTokenSecret: z.string().optional(),
    disabled: z.boolean().default(false),
    description: z.string().optional(),
    targets: z.array(z.string()).optional(),
    os: z.array(PlatformSchema).optional(),
  })
  .superRefine((val, ctx) => {
    const inferred: McpTransport | undefined =
      val.transport ?? (val.command ? 'stdio' : val.url ? 'http' : undefined);
    if (!inferred) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'MCP server must define either `command` (stdio) or `url` (http/sse).',
      });
      return;
    }
    if (inferred === 'stdio' && !val.command) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'stdio MCP server requires `command`.',
      });
    }
    if ((inferred === 'http' || inferred === 'sse') && !val.url) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${inferred} MCP server requires \`url\`.`,
      });
    }
  })
  .transform((val) => ({
    ...val,
    transport: (val.transport ?? (val.command ? 'stdio' : 'http')) as McpTransport,
  }));

export type McpServer = z.infer<typeof McpServerSchema>;

export const McpCatalogSchema = z.object({
  servers: z.record(z.string(), McpServerSchema).default({}),
});
export type McpCatalog = z.infer<typeof McpCatalogSchema>;

export const HookEventSchema = z.enum([
  'SessionStart',
  'PreToolUse',
  'PostToolUse',
  'PreInvocation',
  'PostInvocation',
  'Stop',
]);
export type HookEvent = z.infer<typeof HookEventSchema>;

export const HookSpecSchema = z.object({
  id: z.string().min(1),
  enabled: z.boolean().default(true),
  event: HookEventSchema,
  matcher: z.string().default('all'),
  command: z.string().min(1),
  timeout: z.number().int().positive().default(30),
  description: z.string().optional(),
  os: z.array(PlatformSchema).optional(),
  targets: z.array(z.string()).optional(),
});
export type HookSpec = z.infer<typeof HookSpecSchema>;

export const HooksCatalogSchema = z.object({
  hooks: z.array(HookSpecSchema).default([]),
});
export type HooksCatalog = z.infer<typeof HooksCatalogSchema>;

export const PackageManagerSchema = z.enum([
  'winget',
  'scoop',
  'brew',
  'apt',
  'dnf',
  'pacman',
  'npm',
  'pnpm',
  'uv',
  'pip',
  'cargo',
  'script',
]);
export type PackageManager = z.infer<typeof PackageManagerSchema>;

export const ToolInstallSpecSchema = z.object({
  manager: PackageManagerSchema,
  package: z.string().optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
});
export type ToolInstallSpec = z.infer<typeof ToolInstallSpecSchema>;

export const ToolSpecSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  category: z.enum(['runtime', 'agent', 'mcp-runtime', 'cli']).default('cli'),
  required: z.boolean().default(false),
  description: z.string().optional(),
  verify: z.object({
    command: z.string().min(1),
    minVersion: z.string().optional(),
    versionRegex: z.string().optional(),
  }),
  install: z.object({
    windows: ToolInstallSpecSchema.optional(),
    macos: ToolInstallSpecSchema.optional(),
    linux: ToolInstallSpecSchema.optional(),
    all: ToolInstallSpecSchema.optional(),
  }),
});
export type ToolSpec = z.infer<typeof ToolSpecSchema>;

export const ToolsCatalogSchema = z.object({
  tools: z.array(ToolSpecSchema).default([]),
});
export type ToolsCatalog = z.infer<typeof ToolsCatalogSchema>;

export const SecretSpecSchema = z.object({
  key: z.string().regex(/^[A-Z][A-Z0-9_]*$/, 'Secret key must be UPPER_SNAKE_CASE'),
  description: z.string().optional(),
  required: z.boolean().default(true),
  url: z.string().optional(),
  defaultHint: z.string().optional(),
});
export type SecretSpec = z.infer<typeof SecretSpecSchema>;

export const SecretsCatalogSchema = z.object({
  secrets: z.array(SecretSpecSchema).default([]),
});
export type SecretsCatalog = z.infer<typeof SecretsCatalogSchema>;

export interface CanonicalHarness {
  repoPath: string;
  manifest: HarnessManifest;
  rules: RuleItem[];
  skills: SkillItem[];
  commands: CommandItem[];
  subagents: SubagentItem[];
  mcp: Record<string, McpServer>;
  hooks: HookSpec[];
  tools: ToolSpec[];
  secrets: SecretSpec[];
  overrides: Record<string, Record<string, unknown>>;
}
