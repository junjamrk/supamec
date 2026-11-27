import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CommandRunner, WorktreePort } from '../types.js';
import { createDefaultCommandRunner } from './codex.js';

export class GitWorktreeManager implements WorktreePort {
  private readonly cmd: CommandRunner;

  constructor(cmd?: CommandRunner) {
    this.cmd = cmd ?? createDefaultCommandRunner();
  }

  private async git(cwd: string, args: string[], timeoutMs = 60_000) {
    return this.cmd.run('git', args, { cwd, timeoutMs });
  }

  private async hasRef(cwd: string, ref: string): Promise<boolean> {
    const res = await this.git(cwd, ['rev-parse', '--verify', '--quiet', ref]);
    return res.code === 0;
  }

  private async resolveBaseRef(cwd: string, baseBranch: string): Promise<string> {
    if (await this.hasRef(cwd, `origin/${baseBranch}`)) {
      return `origin/${baseBranch}`;
    }
    if (await this.hasRef(cwd, baseBranch)) {
      return baseBranch;
    }
    return 'HEAD';
  }

  async fetch(repoPath: string): Promise<void> {
    const remotes = await this.git(repoPath, ['remote']);
    if (remotes.code !== 0 || !remotes.stdout.trim()) {
      return;
    }
    const res = await this.git(repoPath, ['fetch', '--prune'], 120_000);
    if (res.code !== 0) {
      throw new Error(`git fetch failed in ${repoPath}: ${res.stderr.trim() || res.stdout.trim()}`);
    }
  }

  async create(repoPath: string, worktreePath: string, baseBranch: string, branchName: string): Promise<void> {
    mkdirSync(dirname(worktreePath), { recursive: true });
    const startPoint = await this.resolveBaseRef(repoPath, baseBranch);

    // Try standard worktree add with new branch; if branch already exists from a prior crashed run, reset with -B
    let res = await this.git(repoPath, ['worktree', 'add', '-b', branchName, worktreePath, startPoint]);
    if (res.code !== 0 && res.stderr.includes('already exists')) {
      res = await this.git(repoPath, ['worktree', 'add', '-B', branchName, worktreePath, startPoint]);
    }
    if (res.code !== 0) {
      throw new Error(
        `git worktree add failed (${branchName} from ${startPoint}): ${res.stderr.trim() || res.stdout.trim()}`,
      );
    }
  }

  async remove(repoPath: string, worktreePath: string): Promise<void> {
    const res = await this.git(repoPath, ['worktree', 'remove', '--force', worktreePath]);
    await this.git(repoPath, ['worktree', 'prune']);
    if (res.code !== 0 && !res.stderr.includes('is not a working tree')) {
      throw new Error(`git worktree remove failed: ${res.stderr.trim() || res.stdout.trim()}`);
    }
  }

  async rebaseDryRun(worktreePath: string, baseBranch: string): Promise<{ ok: boolean; conflicts: string[] }> {
    const targetRef = await this.resolveBaseRef(worktreePath, baseBranch);
    const mergeTree = await this.git(worktreePath, ['merge-tree', '--write-tree', targetRef, 'HEAD']);

    if (mergeTree.code === 0) {
      return { ok: true, conflicts: [] };
    }

    // Modern git merge-tree exits 1 on conflict and lists CONFLICT lines
    if (mergeTree.code === 1) {
      const combined = `${mergeTree.stdout}\n${mergeTree.stderr}`;
      const conflicts = combined
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.startsWith('CONFLICT'))
        .map((line) => {
          const match = line.match(/in\s+(.+)$/);
          return match?.[1]?.trim() || line;
        });
      return {
        ok: false,
        conflicts: conflicts.length > 0 ? conflicts : ['merge conflict detected'],
      };
    }

    // Legacy fallback if --write-tree is unsupported
    const baseRes = await this.git(worktreePath, ['merge-base', targetRef, 'HEAD']);
    if (baseRes.code !== 0) {
      return { ok: false, conflicts: [mergeTree.stderr.trim() || 'unable to compute merge-base'] };
    }
    const legacy = await this.git(worktreePath, ['merge-tree', baseRes.stdout.trim(), targetRef, 'HEAD']);
    const hasConflict = legacy.stdout.includes('<<<<<<<') || legacy.stdout.includes('changed in both');
    return {
      ok: !hasConflict,
      conflicts: hasConflict ? ['merge conflict detected'] : [],
    };
  }

  async rebase(worktreePath: string, baseBranch: string): Promise<{ ok: boolean; error?: string }> {
    const targetRef = await this.resolveBaseRef(worktreePath, baseBranch);
    const res = await this.git(worktreePath, ['rebase', targetRef]);
    if (res.code === 0) {
      return { ok: true };
    }
    await this.git(worktreePath, ['rebase', '--abort']);
    return {
      ok: false,
      error: res.stderr.trim() || res.stdout.trim() || 'git rebase failed',
    };
  }

  async diffStat(
    worktreePath: string,
    baseRef?: string,
  ): Promise<{ files: number; insertions: number; deletions: number; changedFiles: string[]; diff: string }> {
    let ref = baseRef;
    if (ref && !(await this.hasRef(worktreePath, ref))) {
      ref = await this.resolveBaseRef(worktreePath, ref);
    }

    const diffArgs = ref ? ['diff', '--numstat', `${ref}...HEAD`] : ['diff', '--numstat', 'HEAD'];
    const rawArgs = ref ? ['diff', `${ref}...HEAD`] : ['diff', 'HEAD'];

    let numstatRes = await this.git(worktreePath, diffArgs);
    let diffRes = await this.git(worktreePath, rawArgs);

    // If diff against ref...HEAD is empty, check working tree against ref or HEAD
    if (!numstatRes.stdout.trim()) {
      const wtRef = ref ?? 'HEAD';
      numstatRes = await this.git(worktreePath, ['diff', '--numstat', wtRef]);
      diffRes = await this.git(worktreePath, ['diff', wtRef]);
    }

    let insertions = 0;
    let deletions = 0;
    const changedSet = new Set<string>();

    for (const line of numstatRes.stdout.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split('\t');
      if (parts.length < 3) continue;
      const ins = Number.parseInt(parts[0] ?? '0', 10);
      const del = Number.parseInt(parts[1] ?? '0', 10);
      const file = parts.slice(2).join('\t');
      if (!Number.isNaN(ins)) insertions += ins;
      if (!Number.isNaN(del)) deletions += del;
      if (file) changedSet.add(file);
    }

    const wtFiles = await this.changedFiles(worktreePath);
    for (const f of wtFiles) {
      changedSet.add(f);
    }

    const changedFiles = [...changedSet].sort();
    return {
      files: changedFiles.length,
      insertions,
      deletions,
      changedFiles,
      diff: diffRes.stdout,
    };
  }

  async changedFiles(worktreePath: string): Promise<string[]> {
    const res = await this.git(worktreePath, ['status', '--porcelain=v1', '-uall']);
    if (res.code !== 0) {
      throw new Error(`git status failed: ${res.stderr.trim()}`);
    }
    const files = new Set<string>();
    for (const line of res.stdout.split('\n')) {
      if (line.length < 4) continue;
      let pathPart = line.slice(3).trim();
      if (pathPart.includes(' -> ')) {
        pathPart = pathPart.split(' -> ').pop()!.trim();
      }
      if (pathPart.startsWith('"') && pathPart.endsWith('"')) {
        pathPart = pathPart.slice(1, -1);
      }
      if (pathPart) files.add(pathPart);
    }
    return [...files].sort();
  }

  async fileSha(filePath: string): Promise<string> {
    const buf = readFileSync(filePath);
    return createHash('sha256').update(buf).digest('hex');
  }

  async headSha(repoOrWorktreePath: string, ref = 'HEAD'): Promise<string> {
    const res = await this.git(repoOrWorktreePath, ['rev-parse', ref]);
    if (res.code !== 0) {
      throw new Error(`git rev-parse ${ref} failed: ${res.stderr.trim()}`);
    }
    return res.stdout.trim();
  }

  async commitAll(worktreePath: string, message: string): Promise<string> {
    const addRes = await this.git(worktreePath, ['add', '-A']);
    if (addRes.code !== 0) {
      throw new Error(`git add failed: ${addRes.stderr.trim()}`);
    }

    // Check if there is anything staged to commit
    const statusRes = await this.git(worktreePath, ['diff', '--cached', '--quiet']);
    if (statusRes.code === 0) {
      return this.headSha(worktreePath, 'HEAD');
    }

    let commitRes = await this.git(worktreePath, ['commit', '-m', message]);
    if (commitRes.code !== 0 && /user\.name|user\.email|Author identity/i.test(commitRes.stderr)) {
      commitRes = await this.git(worktreePath, [
        '-c',
        'user.name=aiu-spy',
        '-c',
        'user.email=aiu-spy@local',
        'commit',
        '-m',
        message,
      ]);
    }
    if (commitRes.code !== 0) {
      throw new Error(`git commit failed: ${commitRes.stderr.trim() || commitRes.stdout.trim()}`);
    }
    return this.headSha(worktreePath, 'HEAD');
  }

  async push(worktreePath: string, branch: string): Promise<void> {
    const res = await this.git(worktreePath, ['push', '-u', 'origin', branch], 120_000);
    if (res.code !== 0) {
      throw new Error(`git push failed: ${res.stderr.trim() || res.stdout.trim()}`);
    }
  }
}
