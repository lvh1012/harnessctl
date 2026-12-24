import fs from 'node:fs/promises';
import path from 'node:path';
import {
  BackupManifestSchema,
  type BackupFileRecord,
  type BackupManifest,
  type Lockfile,
} from '../types/state';
import {
  ensureDir,
  fileExists,
  getHarnessPaths,
  isDirectory,
  writeLockfile,
} from './paths';
import type { ApplyPlan, PlannedOperation } from './planner';

export interface ApplyOptions {
  homeDir: string;
  force?: boolean;
  skipTargetKeys?: Set<string>;
  description?: string;
}

export interface ApplyResult {
  backupId: string | null;
  backupDir: string | null;
  appliedCount: number;
  skippedCount: number;
  deletedCount: number;
  blockedByDrift: PlannedOperation[];
}

function makeBackupId(): string {
  const iso = new Date().toISOString().replace(/[:.]/g, '-');
  const rand = Math.random().toString(36).slice(2, 6);
  return `${iso}_${rand}`;
}

async function atomicWriteFile(targetPath: string, content: string): Promise<void> {
  await ensureDir(path.dirname(targetPath));
  const tmpPath = `${targetPath}.harnessctl-tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmpPath, content, 'utf8');
  await fs.rename(tmpPath, targetPath);
}

export async function applyPlan(
  plan: ApplyPlan,
  options: ApplyOptions,
): Promise<ApplyResult> {
  const { homeDir, force = false, skipTargetKeys = new Set<string>(), description } = options;

  const actionable = plan.operations.filter(
    (op) => op.action !== 'unchanged' && !skipTargetKeys.has(op.targetKey),
  );

  const blockedByDrift = actionable.filter((op) => op.driftDetected && !force);
  if (blockedByDrift.length > 0) {
    return {
      backupId: null,
      backupDir: null,
      appliedCount: 0,
      skippedCount: plan.operations.length,
      deletedCount: 0,
      blockedByDrift,
    };
  }

  const nextLockfile: Lockfile = structuredClone(plan.lockfile);
  const now = new Date().toISOString();
  let lockMetadataUpdated = false;

  // Ensure lockfile adopts unchanged managed entries (e.g. after `import` -> first `apply`)
  for (const op of plan.operations) {
    if (op.action !== 'unchanged' || skipTargetKeys.has(op.targetKey)) continue;
    const prev = nextLockfile.entries[op.targetKey];
    const desiredKeys = op.managedKeyPaths ?? [];
    const prevKeys = prev?.managedKeyPaths ?? [];
    const keysDiffer =
      prevKeys.length !== desiredKeys.length ||
      prevKeys.some((k, i) => k !== desiredKeys[i]);
    if (!prev || keysDiffer || prev.managedSha256 !== (op.nextManagedSha256 ?? op.nextFileSha256 ?? '')) {
      nextLockfile.entries[op.targetKey] = {
        adapterId: op.adapterId,
        managedId: op.managedId,
        kind: op.kind,
        targetPath: op.targetPath,
        format: op.format,
        fileSha256: op.nextFileSha256 ?? '',
        managedSha256: op.nextManagedSha256 ?? op.nextFileSha256 ?? '',
        managedKeyPaths: op.managedKeyPaths,
        updatedAt: now,
      };
      lockMetadataUpdated = true;
    }
  }

  if (actionable.length === 0) {
    if (lockMetadataUpdated) {
      await writeLockfile(homeDir, nextLockfile);
    }
    return {
      backupId: null,
      backupDir: null,
      appliedCount: 0,
      skippedCount: plan.operations.length,
      deletedCount: 0,
      blockedByDrift: [],
    };
  }

  const harnessPaths = getHarnessPaths(homeDir);
  const backupId = makeBackupId();
  const backupDir = path.join(harnessPaths.backupsDir, backupId);
  const backupFilesDir = path.join(backupDir, 'files');
  await ensureDir(backupFilesDir);

  const backupRecords: BackupFileRecord[] = [];
  let appliedCount = 0;
  let deletedCount = 0;

  // Step 1: Backup every target file before mutating
  for (let i = 0; i < actionable.length; i++) {
    const op = actionable[i]!;
    const existed = await fileExists(op.targetPath);
    if (existed) {
      const safeName = `${String(i).padStart(4, '0')}_${path.basename(op.targetPath)}`;
      const backupRel = path.join('files', safeName);
      await fs.copyFile(op.targetPath, path.join(backupDir, backupRel));
      backupRecords.push({
        targetPath: op.targetPath,
        existed: true,
        backupRelativePath: backupRel,
      });
    } else {
      backupRecords.push({
        targetPath: op.targetPath,
        existed: false,
      });
    }
  }

  const manifest: BackupManifest = {
    id: backupId,
    createdAt: now,
    description: description ?? `Apply targets: ${plan.adapterIds.join(', ')}`,
    previousLockfile: structuredClone(plan.lockfile),
    files: backupRecords,
  };
  await fs.writeFile(
    path.join(backupDir, 'manifest.json'),
    JSON.stringify(manifest, null, 2) + '\n',
    'utf8',
  );

  // Step 2: Execute writes and deletes
  for (const op of actionable) {
    if (op.action === 'delete') {
      if (await fileExists(op.targetPath)) {
        await fs.unlink(op.targetPath);
        deletedCount++;
      }
      delete nextLockfile.entries[op.targetKey];
      continue;
    }

    if (op.nextContent === undefined) continue;
    await atomicWriteFile(op.targetPath, op.nextContent);
    appliedCount++;

    if (op.kind === 'structured' && (!op.managedKeyPaths || op.managedKeyPaths.length === 0)) {
      delete nextLockfile.entries[op.targetKey];
    } else {
      nextLockfile.entries[op.targetKey] = {
        adapterId: op.adapterId,
        managedId: op.managedId,
        kind: op.kind,
        targetPath: op.targetPath,
        format: op.format,
        fileSha256: op.nextFileSha256 ?? '',
        managedSha256: op.nextManagedSha256 ?? op.nextFileSha256 ?? '',
        managedKeyPaths: op.managedKeyPaths,
        updatedAt: now,
      };
    }
  }

  await writeLockfile(homeDir, nextLockfile);

  return {
    backupId,
    backupDir,
    appliedCount,
    skippedCount: plan.operations.length - actionable.length,
    deletedCount,
    blockedByDrift: [],
  };
}

export async function listBackups(homeDir: string): Promise<BackupManifest[]> {
  const { backupsDir } = getHarnessPaths(homeDir);
  if (!(await isDirectory(backupsDir))) return [];

  const dirs = (await fs.readdir(backupsDir, { withFileTypes: true }))
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
    .reverse();

  const manifests: BackupManifest[] = [];
  for (const dirName of dirs) {
    const manifestPath = path.join(backupsDir, dirName, 'manifest.json');
    if (!(await fileExists(manifestPath))) continue;
    try {
      const raw = await fs.readFile(manifestPath, 'utf8');
      manifests.push(BackupManifestSchema.parse(JSON.parse(raw)));
    } catch {
      // Ignore corrupt backup entries
    }
  }
  return manifests;
}

export async function rollbackBackup(
  homeDir: string,
  backupId?: string,
): Promise<{ restoredId: string; restoredFiles: number; removedCreatedFiles: number }> {
  const backups = await listBackups(homeDir);
  if (backups.length === 0) {
    throw new Error('No backups available to rollback.');
  }

  const target = backupId
    ? backups.find((b) => b.id === backupId)
    : backups[0];

  if (!target) {
    throw new Error(`Backup '${backupId}' not found.`);
  }

  const { backupsDir } = getHarnessPaths(homeDir);
  const backupDir = path.join(backupsDir, target.id);

  let restoredFiles = 0;
  let removedCreatedFiles = 0;

  for (const record of target.files) {
    if (record.existed && record.backupRelativePath) {
      const src = path.join(backupDir, record.backupRelativePath);
      if (await fileExists(src)) {
        await ensureDir(path.dirname(record.targetPath));
        await fs.copyFile(src, record.targetPath);
        restoredFiles++;
      }
    } else if (!record.existed) {
      if (await fileExists(record.targetPath)) {
        await fs.unlink(record.targetPath);
        removedCreatedFiles++;
      }
    }
  }

  if (target.previousLockfile) {
    await writeLockfile(homeDir, target.previousLockfile);
  }

  return {
    restoredId: target.id,
    restoredFiles,
    removedCreatedFiles,
  };
}
