import { z } from 'zod';

export const LocalConfigSchema = z.object({
  version: z.number().int().default(1),
  repoPath: z.string().min(1),
  repoUrl: z.string().optional(),
  lastSyncAt: z.string().optional(),
  lastApplyAt: z.string().optional(),
});
export type LocalConfig = z.infer<typeof LocalConfigSchema>;

export const LockEntrySchema = z.object({
  adapterId: z.string(),
  managedId: z.string(),
  kind: z.enum(['file', 'dir-file', 'structured']),
  targetPath: z.string(),
  format: z.enum(['json', 'jsonc', 'toml', 'yaml']).optional(),
  fileSha256: z.string(),
  managedSha256: z.string(),
  managedKeyPaths: z.array(z.string()).optional(),
  updatedAt: z.string(),
});
export type LockEntry = z.infer<typeof LockEntrySchema>;

export const LockfileSchema = z.object({
  version: z.number().int().default(1),
  updatedAt: z.string(),
  entries: z.record(z.string(), LockEntrySchema).default({}),
});
export type Lockfile = z.infer<typeof LockfileSchema>;

export const BackupFileRecordSchema = z.object({
  targetPath: z.string(),
  existed: z.boolean(),
  backupRelativePath: z.string().optional(),
});
export type BackupFileRecord = z.infer<typeof BackupFileRecordSchema>;

export const BackupManifestSchema = z.object({
  id: z.string(),
  createdAt: z.string(),
  description: z.string().optional(),
  previousLockfile: LockfileSchema.optional(),
  files: z.array(BackupFileRecordSchema),
});
export type BackupManifest = z.infer<typeof BackupManifestSchema>;
