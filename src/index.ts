// Public SDK exports for custom harnessctl JS/TS plugin adapters & programmatic integrations
export type {
  AdapterCapabilities,
  AgentAdapter,
  AgentDetectionResult,
  CompatibilityDiagnostic,
  CompileContext,
  CompileOutput,
  DeclarativeAdapterSpec,
  FileOperation,
  ImportContext,
  ImportedFragments,
  StructuredFormat,
} from './types/adapter';

export type {
  AbstractTool,
  CanonicalHarness,
  CommandItem,
  HarnessManifest,
  HarnessOptions,
  HookEvent,
  HookSpec,
  McpServer,
  McpTransport,
  PackageManager,
  RuleItem,
  RuleTrigger,
  SecretSpec,
  SkillItem,
  SubagentItem,
  ToolInstallSpec,
  ToolSpec,
} from './types/canonical';

export type { Platform, RuntimeContext } from './types/os';
export type { BackupManifest, LocalConfig, LockEntry, Lockfile } from './types/state';

export { createDeclarativeAdapter } from './adapters/declarative-engine';
export { getBuiltinAdapters, loadAdapterRegistry, resolveSelectedAdapters } from './adapters/registry';
export { applyPlan, listBackups, rollbackBackup } from './core/applier';
export { generateBootstrapScripts } from './core/bootstrap-gen';
export { loadCanonicalHarness, scaffoldSsotRepo } from './core/loader';
export { expandHome, getHarnessPaths } from './core/paths';
export { buildApplyPlan } from './core/planner';
export { scanRepoForSecrets, scrubObjectSecrets } from './core/secret-guard';
export { computeSmartMerge, toJsonPointer, fromJsonPointer } from './core/smart-merge';
export {
  Argon2idParamsSchema,
  EncryptedVaultSchema,
  decryptVault,
  encryptVault,
  type Argon2idParams,
  type EncryptedVaultEnvelope,
} from './core/vault';
export { runImport } from './importer/importer';
