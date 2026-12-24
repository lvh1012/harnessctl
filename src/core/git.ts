import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileExists } from './paths';

const execFileAsync = promisify(execFile);

export interface GitCommandResult {
  stdout: string;
  stderr: string;
}

export interface GitStatusSummary {
  isRepo: boolean;
  branch: string;
  remoteUrl?: string;
  ahead: number;
  behind: number;
  staged: string[];
  unstaged: string[];
  untracked: string[];
  clean: boolean;
}

export async function runGit(
  args: string[],
  cwd?: string,
): Promise<GitCommandResult> {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      windowsHide: true,
      maxBuffer: 10 * 1024 * 1024,
    });
    return { stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    const error = err as { stderr?: string; stdout?: string; message?: string };
    const detail = error.stderr?.trim() || error.stdout?.trim() || error.message || String(err);
    throw new Error(`git ${args.join(' ')} failed: ${detail}`);
  }
}

export async function isGitAvailable(): Promise<boolean> {
  try {
    await runGit(['--version']);
    return true;
  } catch {
    return false;
  }
}

export async function isGitRepo(repoPath: string): Promise<boolean> {
  return fileExists(path.join(repoPath, '.git'));
}

export async function gitInit(repoPath: string): Promise<void> {
  await runGit(['init'], repoPath);
}

export async function gitClone(repoUrl: string, targetDir: string): Promise<void> {
  await runGit(['clone', repoUrl, targetDir]);
}

export async function gitGetRemoteUrl(repoPath: string, remote = 'origin'): Promise<string | undefined> {
  try {
    const { stdout } = await runGit(['remote', 'get-url', remote], repoPath);
    return stdout || undefined;
  } catch {
    return undefined;
  }
}

export async function gitSetRemote(repoPath: string, url: string, remote = 'origin'): Promise<void> {
  const existing = await gitGetRemoteUrl(repoPath, remote);
  if (existing) {
    await runGit(['remote', 'set-url', remote, url], repoPath);
  } else {
    await runGit(['remote', 'add', remote, url], repoPath);
  }
}

export async function gitStatus(repoPath: string): Promise<GitStatusSummary> {
  if (!(await isGitRepo(repoPath))) {
    return {
      isRepo: false,
      branch: '',
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
      untracked: [],
      clean: true,
    };
  }

  const remoteUrl = await gitGetRemoteUrl(repoPath);
  const { stdout } = await runGit(['status', '--porcelain=v1', '-b'], repoPath);
  const lines = stdout ? stdout.split(/\r?\n/) : [];

  let branch = 'main';
  let ahead = 0;
  let behind = 0;
  const staged: string[] = [];
  const unstaged: string[] = [];
  const untracked: string[] = [];

  for (const line of lines) {
    if (line.startsWith('## ')) {
      const header = line.slice(3);
      const branchMatch = header.match(/^(?:No commits yet on )?([^\s.]+)/);
      if (branchMatch && branchMatch[1]) {
        branch = branchMatch[1];
      }
      const aheadMatch = header.match(/ahead (\d+)/);
      if (aheadMatch && aheadMatch[1]) ahead = Number(aheadMatch[1]);
      const behindMatch = header.match(/behind (\d+)/);
      if (behindMatch && behindMatch[1]) behind = Number(behindMatch[1]);
      continue;
    }
    if (line.length < 3) continue;
    const x = line[0]!;
    const y = line[1]!;
    const file = line.slice(3).trim();
    if (x === '?' && y === '?') {
      untracked.push(file);
    } else {
      if (x !== ' ') staged.push(file);
      if (y !== ' ') unstaged.push(file);
    }
  }

  return {
    isRepo: true,
    branch,
    remoteUrl,
    ahead,
    behind,
    staged,
    unstaged,
    untracked,
    clean: staged.length === 0 && unstaged.length === 0 && untracked.length === 0,
  };
}

export async function gitPullRebase(repoPath: string): Promise<GitCommandResult> {
  return runGit(['pull', '--rebase'], repoPath);
}

export async function gitAddCommit(
  repoPath: string,
  message: string,
): Promise<{ committed: boolean; stdout: string }> {
  await runGit(['add', '-A'], repoPath);
  const status = await gitStatus(repoPath);
  if (status.staged.length === 0) {
    return { committed: false, stdout: 'Nothing to commit.' };
  }
  const res = await runGit(['commit', '-m', message], repoPath);
  return { committed: true, stdout: res.stdout };
}

export async function gitPush(repoPath: string): Promise<GitCommandResult> {
  const status = await gitStatus(repoPath);
  try {
    return await runGit(['push'], repoPath);
  } catch (err) {
    // Handle initial push where upstream isn't set yet
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('has no upstream branch') || msg.includes('set-upstream')) {
      return runGit(['push', '-u', 'origin', status.branch || 'HEAD'], repoPath);
    }
    throw err;
  }
}
