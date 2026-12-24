import fs from 'node:fs/promises';
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import type {
  AgentAdapter,
  CompatibilityDiagnostic,
  CompileContext,
  FileOperation,
  StructuredFormat,
} from '../types/adapter';
import type { CanonicalHarness } from '../types/canonical';
import type { RuntimeContext } from '../types/os';
import type { Lockfile } from '../types/state';
import {
  fileExists,
  normalizeTargetKey,
  readLockfile,
  sha256,
  walkFilesRecursive,
} from './paths';
import {
  collectSensitiveValues,
  extractSecretRefs,
  maskSecretsInText,
  resolvePlaceholdersDeep,
  resolvePlaceholdersInString,
  type SecretStore,
} from './secret-resolver';
import { computeSmartMerge } from './smart-merge';

export type PlanActionKind = 'create' | 'update' | 'prune' | 'delete' | 'unchanged';

export interface PlannedOperation {
  action: PlanActionKind;
  kind: 'file' | 'dir-file' | 'structured';
  adapterId: string;
  managedId: string;
  targetPath: string;
  targetKey: string;
  format?: StructuredFormat;
  nextContent?: string;
  nextFileSha256?: string;
  nextManagedSha256?: string;
  managedKeyPaths?: string[];
  driftDetected: boolean;
  driftReason?: string;
  diff?: string;
}

export interface ApplyPlan {
  adapterIds: string[];
  operations: PlannedOperation[];
  diagnostics: CompatibilityDiagnostic[];
  missingSecrets: string[];
  lockfile: Lockfile;
  summary: {
    create: number;
    update: number;
    prune: number;
    delete: number;
    unchanged: number;
    drifted: number;
  };
}

interface CoalescedStructuredOp {
  adapterId: string;
  managedId: string;
  targetPath: string;
  format: StructuredFormat;
  managedPaths: Record<string, unknown>;
}

interface ExpandedFileOp {
  kind: 'file' | 'dir-file';
  adapterId: string;
  managedId: string;
  targetPath: string;
  content: string;
}

export async function buildApplyPlan(params: {
  harness: CanonicalHarness;
  adapters: AgentAdapter[];
  runtime: RuntimeContext;
  secretStore: SecretStore;
}): Promise<ApplyPlan> {
  const { harness, adapters, runtime, secretStore } = params;
  const lockfile = await readLockfile(runtime.homeDir);
  const missingSecretSet = new Set<string>();

  const referencedSecrets = new Set<string>([
    ...harness.secrets.map((s) => s.key),
    ...extractSecretRefs(harness.mcp),
    ...extractSecretRefs(harness.hooks),
    ...extractSecretRefs(harness.overrides),
  ]);
  for (const srv of Object.values(harness.mcp)) {
    if (srv.bearerTokenSecret) referencedSecrets.add(srv.bearerTokenSecret);
  }

  const sensitiveValues = collectSensitiveValues(secretStore, referencedSecrets);

  const compileCtx: CompileContext = {
    runtime,
    resolveString: (input) =>
      resolvePlaceholdersInString(input, secretStore, { missing: missingSecretSet }),
    resolveValue: (input) =>
      resolvePlaceholdersDeep(input, secretStore, { missing: missingSecretSet }),
  };

  const compiledOutputs = await Promise.all(
    adapters.map((adapter) => adapter.compile(harness, compileCtx)),
  );

  const diagnostics: CompatibilityDiagnostic[] = [];
  const rawOps: FileOperation[] = [];
  for (const output of compiledOutputs) {
    diagnostics.push(...output.diagnostics);
    rawOps.push(...output.operations);
  }

  // Expand copy-dir and coalesce merge-structured by targetKey
  const fileOpsByKey = new Map<string, ExpandedFileOp>();
  const structuredOpsByKey = new Map<string, CoalescedStructuredOp>();

  for (const op of rawOps) {
    if (op.kind === 'write-file') {
      const key = normalizeTargetKey(op.targetPath);
      fileOpsByKey.set(key, {
        kind: 'file',
        adapterId: op.adapterId,
        managedId: op.managedId,
        targetPath: path.resolve(op.targetPath),
        content: op.content,
      });
    } else if (op.kind === 'copy-dir') {
      const sourceFiles = await walkFilesRecursive(op.sourceDir);
      const handledRel = new Set<string>();
      for (const srcFile of sourceFiles) {
        const rel = path.relative(op.sourceDir, srcFile).replace(/\\/g, '/');
        handledRel.add(rel);
        const destPath = path.resolve(op.targetDir, rel);
        const content =
          op.fileOverrides && rel in op.fileOverrides
            ? op.fileOverrides[rel]!
            : await fs.readFile(srcFile, 'utf8');
        const key = normalizeTargetKey(destPath);
        fileOpsByKey.set(key, {
          kind: 'dir-file',
          adapterId: op.adapterId,
          managedId: `${op.managedId}:${rel}`,
          targetPath: destPath,
          content,
        });
      }
      if (op.fileOverrides) {
        for (const [rel, content] of Object.entries(op.fileOverrides)) {
          if (handledRel.has(rel)) continue;
          const destPath = path.resolve(op.targetDir, rel);
          const key = normalizeTargetKey(destPath);
          fileOpsByKey.set(key, {
            kind: 'dir-file',
            adapterId: op.adapterId,
            managedId: `${op.managedId}:${rel}`,
            targetPath: destPath,
            content,
          });
        }
      }
    } else if (op.kind === 'merge-structured') {
      const key = normalizeTargetKey(op.targetPath);
      const existing = structuredOpsByKey.get(key);
      if (existing) {
        Object.assign(existing.managedPaths, op.managedPaths);
      } else {
        structuredOpsByKey.set(key, {
          adapterId: op.adapterId,
          managedId: op.managedId,
          targetPath: path.resolve(op.targetPath),
          format: op.format,
          managedPaths: { ...op.managedPaths },
        });
      }
    }
  }

  const planned: PlannedOperation[] = [];
  const plannedAdapterIds = new Set(adapters.map((a) => a.id));

  // 1. Evaluate file operations
  for (const [targetKey, op] of fileOpsByKey.entries()) {
    const exists = await fileExists(op.targetPath);
    const existingContent = exists ? await fs.readFile(op.targetPath, 'utf8') : null;
    const nextSha = sha256(op.content);
    const prevLock = lockfile.entries[targetKey];

    let driftDetected = false;
    let driftReason: string | undefined;

    if (existingContent !== null) {
      const currentSha = sha256(existingContent);
      if (prevLock && currentSha !== prevLock.fileSha256 && currentSha !== nextSha) {
        driftDetected = true;
        driftReason = 'File was modified outside harnessctl since last apply.';
      } else if (!prevLock && currentSha !== nextSha) {
        driftDetected = true;
        driftReason = 'Pre-existing unmanaged file exists at target path.';
      }
    }

    const action: PlanActionKind =
      existingContent === null
        ? 'create'
        : sha256(existingContent) === nextSha
          ? 'unchanged'
          : 'update';

    const diffText =
      action === 'unchanged'
        ? undefined
        : maskSecretsInText(
            createTwoFilesPatch(
              op.targetPath,
              op.targetPath,
              existingContent ?? '',
              op.content,
              'current',
              'desired',
            ),
            sensitiveValues,
          );

    planned.push({
      action,
      kind: op.kind,
      adapterId: op.adapterId,
      managedId: op.managedId,
      targetPath: op.targetPath,
      targetKey,
      nextContent: op.content,
      nextFileSha256: nextSha,
      nextManagedSha256: nextSha,
      driftDetected,
      driftReason,
      diff: diffText,
    });
  }

  // 2. Evaluate structured merge operations
  for (const [targetKey, op] of structuredOpsByKey.entries()) {
    const exists = await fileExists(op.targetPath);
    const existingRaw = exists ? await fs.readFile(op.targetPath, 'utf8') : null;
    const prevLock = lockfile.entries[targetKey];
    const prevManagedPointers = prevLock?.managedKeyPaths ?? [];

    const mergeResult = computeSmartMerge({
      existingRaw,
      format: op.format,
      managedPaths: op.managedPaths,
      previousManagedPointers: prevManagedPointers,
    });

    let driftDetected = false;
    let driftReason: string | undefined;
    if (
      prevLock &&
      existingRaw !== null &&
      mergeResult.currentManagedSha256 !== prevLock.managedSha256 &&
      mergeResult.currentManagedSha256 !== mergeResult.nextManagedSha256
    ) {
      driftDetected = true;
      driftReason = 'Managed section in structured config was manually modified since last apply.';
    }

    let action: PlanActionKind;
    if (existingRaw === null) {
      action = 'create';
    } else if (!mergeResult.changed) {
      action = 'unchanged';
    } else if (
      mergeResult.prunedPointers.length > 0 &&
      mergeResult.nextManagedPointers.length === 0
    ) {
      action = 'prune';
    } else {
      action = 'update';
    }

    const diffText =
      action === 'unchanged'
        ? undefined
        : maskSecretsInText(
            createTwoFilesPatch(
              op.targetPath,
              op.targetPath,
              existingRaw ?? '',
              mergeResult.nextContent,
              'current',
              'desired',
            ),
            sensitiveValues,
          );

    planned.push({
      action,
      kind: 'structured',
      adapterId: op.adapterId,
      managedId: op.managedId,
      targetPath: op.targetPath,
      targetKey,
      format: op.format,
      nextContent: mergeResult.nextContent,
      nextFileSha256: mergeResult.nextFileSha256,
      nextManagedSha256: mergeResult.nextManagedSha256,
      managedKeyPaths: mergeResult.nextManagedPointers,
      driftDetected,
      driftReason,
      diff: diffText,
    });
  }

  // 3. Detect stale lockfile entries for active adapters (files or structured keys removed from SSOT)
  for (const [targetKey, lockEntry] of Object.entries(lockfile.entries)) {
    if (!plannedAdapterIds.has(lockEntry.adapterId)) continue;

    if (lockEntry.kind === 'structured') {
      if (structuredOpsByKey.has(targetKey)) continue;
      if (!lockEntry.managedKeyPaths || lockEntry.managedKeyPaths.length === 0) continue;
      if (!(await fileExists(lockEntry.targetPath))) continue;

      const existingRaw = await fs.readFile(lockEntry.targetPath, 'utf8');
      const format = lockEntry.format ?? 'json';
      const mergeResult = computeSmartMerge({
        existingRaw,
        format,
        managedPaths: {},
        previousManagedPointers: lockEntry.managedKeyPaths,
      });

      if (mergeResult.changed) {
        planned.push({
          action: 'prune',
          kind: 'structured',
          adapterId: lockEntry.adapterId,
          managedId: lockEntry.managedId,
          targetPath: lockEntry.targetPath,
          targetKey,
          format,
          nextContent: mergeResult.nextContent,
          nextFileSha256: mergeResult.nextFileSha256,
          nextManagedSha256: mergeResult.nextManagedSha256,
          managedKeyPaths: [],
          driftDetected:
            mergeResult.currentManagedSha256 !== lockEntry.managedSha256,
          driftReason:
            mergeResult.currentManagedSha256 !== lockEntry.managedSha256
              ? 'Managed section was modified before pruning.'
              : undefined,
          diff: maskSecretsInText(
            createTwoFilesPatch(
              lockEntry.targetPath,
              lockEntry.targetPath,
              existingRaw,
              mergeResult.nextContent,
              'current',
              'pruned',
            ),
            sensitiveValues,
          ),
        });
      }
    } else {
      if (fileOpsByKey.has(targetKey)) continue;
      const exists = await fileExists(lockEntry.targetPath);
      if (!exists) continue;
      const existingRaw = await fs.readFile(lockEntry.targetPath, 'utf8');
      const drifted = sha256(existingRaw) !== lockEntry.fileSha256;
      planned.push({
        action: 'delete',
        kind: lockEntry.kind,
        adapterId: lockEntry.adapterId,
        managedId: lockEntry.managedId,
        targetPath: lockEntry.targetPath,
        targetKey,
        driftDetected: drifted,
        driftReason: drifted
          ? 'Removed managed file has local modifications since last apply.'
          : undefined,
        diff: maskSecretsInText(
          createTwoFilesPatch(
            lockEntry.targetPath,
            '/dev/null',
            existingRaw,
            '',
            'current',
            'deleted',
          ),
          sensitiveValues,
        ),
      });
    }
  }

  planned.sort((a, b) => a.targetPath.localeCompare(b.targetPath));

  const summary = {
    create: 0,
    update: 0,
    prune: 0,
    delete: 0,
    unchanged: 0,
    drifted: 0,
  };
  for (const op of planned) {
    summary[op.action]++;
    if (op.driftDetected && op.action !== 'unchanged') {
      summary.drifted++;
    }
  }

  return {
    adapterIds: adapters.map((a) => a.id),
    operations: planned,
    diagnostics,
    missingSecrets: [...missingSecretSet].sort(),
    lockfile,
    summary,
  };
}
