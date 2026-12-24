import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  LocalConfigSchema,
  LockfileSchema,
  type LocalConfig,
  type Lockfile,
} from '../types/state';

export const HARNESS_HOME_DIR_NAME = '.harnessctl';

export interface HarnessPaths {
  rootDir: string;
  configPath: string;
  lockfilePath: string;
  secretsEnvPath: string;
  backupsDir: string;
  defaultRepoDir: string;
}

export function getHarnessPaths(homeDir: string): HarnessPaths {
  const rootDir = path.join(homeDir, HARNESS_HOME_DIR_NAME);
  return {
    rootDir,
    configPath: path.join(rootDir, 'config.json'),
    lockfilePath: path.join(rootDir, 'state.lock.json'),
    secretsEnvPath: path.join(rootDir, 'secrets.env'),
    backupsDir: path.join(rootDir, 'backups'),
    defaultRepoDir: path.join(rootDir, 'repo'),
  };
}

export function expandHome(inputPath: string, homeDir: string): string {
  if (inputPath === '~') {
    return path.resolve(homeDir);
  }
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.resolve(homeDir, inputPath.slice(2));
  }
  return path.resolve(inputPath);
}

export function normalizeTargetKey(filePath: string): string {
  const resolved = path.resolve(filePath).replace(/\\/g, '/');
  // Normalize Windows drive letter to lowercase for consistent lockfile lookup
  if (/^[A-Z]:\//.test(resolved)) {
    return resolved[0]!.toLowerCase() + resolved.slice(1);
  }
  return resolved;
}

export function sha256(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function isDirectory(dirPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(dirPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

export async function ensureDir(dirPath: string): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true });
}

export async function readLocalConfig(homeDir: string): Promise<LocalConfig | null> {
  const { configPath } = getHarnessPaths(homeDir);
  if (!(await fileExists(configPath))) {
    return null;
  }
  const raw = await fs.readFile(configPath, 'utf8');
  return LocalConfigSchema.parse(JSON.parse(raw));
}

export async function writeLocalConfig(homeDir: string, config: LocalConfig): Promise<void> {
  const paths = getHarnessPaths(homeDir);
  await ensureDir(paths.rootDir);
  const validated = LocalConfigSchema.parse(config);
  await fs.writeFile(paths.configPath, JSON.stringify(validated, null, 2) + '\n', 'utf8');
}

export async function readLockfile(homeDir: string): Promise<Lockfile> {
  const { lockfilePath } = getHarnessPaths(homeDir);
  if (!(await fileExists(lockfilePath))) {
    return {
      version: 1,
      updatedAt: new Date(0).toISOString(),
      entries: {},
    };
  }
  const raw = await fs.readFile(lockfilePath, 'utf8');
  return LockfileSchema.parse(JSON.parse(raw));
}

export async function writeLockfile(homeDir: string, lockfile: Lockfile): Promise<void> {
  const paths = getHarnessPaths(homeDir);
  await ensureDir(paths.rootDir);
  const validated = LockfileSchema.parse({
    ...lockfile,
    updatedAt: new Date().toISOString(),
  });
  await fs.writeFile(paths.lockfilePath, JSON.stringify(validated, null, 2) + '\n', 'utf8');
}

export async function walkFilesRecursive(
  rootDir: string,
  ignoreNames: Set<string> = new Set(['.git', 'node_modules']),
): Promise<string[]> {
  const results: string[] = [];
  if (!(await isDirectory(rootDir))) return results;

  async function walk(current: string): Promise<void> {
    const entries = await fs.readdir(current, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (ignoreNames.has(entry.name)) continue;
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        results.push(fullPath);
      }
    }
  }

  await walk(rootDir);
  return results;
}
