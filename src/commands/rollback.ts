import * as p from '@clack/prompts';
import pc from 'picocolors';
import { listBackups, rollbackBackup } from '../core/applier';
import { createRuntimeContext, type RuntimeContext } from '../types/os';
import { isInteractiveTty, unwrapPrompt } from '../ui/prompts';

export interface RollbackCommandOptions {
  backupId?: string;
  list?: boolean;
  yes?: boolean;
  runtime?: RuntimeContext;
}

export async function rollbackCommand(options: RollbackCommandOptions = {}): Promise<void> {
  const runtime = options.runtime ?? createRuntimeContext();
  const backups = await listBackups(runtime.homeDir);

  if (backups.length === 0) {
    console.log(pc.yellow('No backups found in ~/.harnessctl/backups/.'));
    return;
  }

  if (options.list) {
    console.log(pc.bold('Available backups (newest first):'));
    for (const b of backups) {
      console.log(
        `  ${pc.cyan(b.id)}  ${pc.dim(b.createdAt)}  (${b.files.length} file(s))  ${b.description ?? ''}`,
      );
    }
    return;
  }

  let selectedId = options.backupId;
  if (!selectedId) {
    if (isInteractiveTty() && !options.yes) {
      selectedId = unwrapPrompt(
        await p.select({
          message: 'Select a backup snapshot to restore:',
          options: backups.slice(0, 15).map((b) => ({
            value: b.id,
            label: `${b.id} (${b.files.length} file(s))`,
            hint: b.description,
          })),
        }),
      );
    } else {
      selectedId = backups[0]!.id;
    }
  }

  if (!options.yes && isInteractiveTty()) {
    const ok = unwrapPrompt(
      await p.confirm({
        message: `Restore backup '${selectedId}'? Current files will be reverted to the snapshot.`,
        initialValue: true,
      }),
    );
    if (!ok) {
      p.cancel('Rollback cancelled.');
      return;
    }
  }

  const res = await rollbackBackup(runtime.homeDir, selectedId);
  console.log(
    pc.green(
      `Restored backup '${res.restoredId}': ${res.restoredFiles} file(s) restored, ${res.removedCreatedFiles} newly-created file(s) removed.`,
    ),
  );
}
