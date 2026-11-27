import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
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

  private async listUntrackedFiles(worktreePath: string): Promise<string[]> {
    const res = await this.git(worktreePath, ['ls-files', '--others', '--exclude-standard']);
    if (res.code !== 0) return [];
    return res.stdout
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
  }

  /**
   * P0-04: Returns EVERY file changed relative to `baseSha`:
   * committed changes since `baseSha`, staged/unstaged modifications,
   * BOTH old and new paths of renames/copies, AND untracked files.
   */
  async changedFilesSince(worktreePath: string, baseSha: string): Promise<string[]> {
    const files = new Set<string>();

    const diffRes = await this.git(worktreePath, ['diff', '--name-status', '-M', baseSha]);
    if (diffRes.code !== 0) {
      throw new Error(`git diff --name-status ${baseSha} failed: ${diffRes.stderr.trim()}`);
    }

    for (const rawLine of diffRes.stdout.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split('\t');
      const status = parts[0] ?? '';
      if ((status.startsWith('R') || status.startsWith('C')) && parts.length >= 3) {
        if (parts[1]) files.add(parts[1].trim());
        if (parts[2]) files.add(parts[2].trim());
      } else if (parts[1]) {
        files.add(parts[1].trim());
      }
    }

    const untracked = await this.listUntrackedFiles(worktreePath);
    for (const f of untracked) {
      files.add(f);
    }

    return [...files].sort();
  }

  /**
   * P0-04: Returns full diff stat + unified diff for the ENTIRE candidate tree against `baseSha`,
   * including committed changes since `baseSha`, staged/unstaged changes, renames, AND full
   * contents of untracked non-ignored files that Step 5 `commitAll` will stage.
   */
  async diffStatSince(
    worktreePath: string,
    baseSha: string,
  ): Promise<{ files: number; insertions: number; deletions: number; changedFiles: string[]; diff: string }> {
    const [numstatRes, diffRes, allChanged, untracked] = await Promise.all([
      this.git(worktreePath, ['diff', '--numstat', '-M', baseSha]),
      this.git(worktreePath, ['diff', '-M', baseSha]),
      this.changedFilesSince(worktreePath, baseSha),
      this.listUntrackedFiles(worktreePath),
    ]);

    let insertions = 0;
    let deletions = 0;
    const trackedSet = new Set<string>();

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
      if (file) trackedSet.add(file);
    }

    const untrackedDiffParts: string[] = [];
    for (const relPath of untracked) {
      if (trackedSet.has(relPath)) continue;
      const fullPath = join(worktreePath, relPath);
      if (!existsSync(fullPath)) continue;
      try {
        const content = readFileSync(fullPath, 'utf8');
        const lines = content === '' ? [] : content.replace(/\n$/, '').split('\n');
        insertions += lines.length;
        const body = lines.map((l) => `+${l}`).join('\n');
        untrackedDiffParts.push(
          [
            `diff --git a/${relPath} b/${relPath}`,
            'new file mode 100644',
            '--- /dev/null',
            `+++ b/${relPath}`,
            `@@ -0,0 +1,${lines.length} @@`,
            body,
          ].join('\n'),
        );
      } catch {
        // binary or unreadable file; still counted in allChanged
      }
    }

    const fullDiff = [diffRes.stdout.trimEnd(), ...untrackedDiffParts]
      .filter((s) => s.length > 0)
      .join('\n');

    return {
      files: allChanged.length,
      insertions,
      deletions,
      changedFiles: allChanged,
      diff: fullDiff,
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
    return this.diffStatSince(worktreePath, ref ?? 'HEAD');
  }

  async changedFiles(worktreePath: string): Promise<string[]> {
    const res = await this.git(worktreePath, ['status', '--porcelain=v1', '-uall']);
    if (res.code !== 0) {
      throw new Error(`git status failed: ${res.stderr.trim()}`);
    }
    const files = new Set<string>();
    for (const line of res.stdout.split('\n')) {
      if (line.length < 4) continue;
      const pathPart = line.slice(3).trim();
      if (pathPart.includes(' -> ')) {
        for (const seg of pathPart.split(' -> ')) {
          const cleaned = seg.trim().replace(/^"|"$/g, '');
          if (cleaned) files.add(cleaned);
        }
      } else {
        const cleaned = pathPart.replace(/^"|"$/g, '');
        if (cleaned) files.add(cleaned);
      }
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

  /**
   * P1-03: Creates an isolated revert branch & worktree (separate from any ongoing repair worktree),
   * verifies `targetCommit` exists, runs `git revert --no-edit`, and returns the new revert SHA.
   */
  async createRevertBranch(
    repoPath: string,
    worktreePath: string,
    baseBranch: string,
    branchName: string,
    targetCommit: string,
  ): Promise<{ revertSha: string }> {
    const verify = await this.git(repoPath, ['rev-parse', '--verify', '--quiet', `${targetCommit}^{commit}`]);
    if (verify.code !== 0) {
      throw new Error(`Cannot revert unknown commit: ${targetCommit}`);
    }
    const resolvedCommit = verify.stdout.trim();

    await this.create(repoPath, worktreePath, baseBranch, branchName);

    let revertRes = await this.git(worktreePath, ['revert', '--no-edit', resolvedCommit]);
    if (revertRes.code !== 0 && /user\.name|user\.email|Author identity/i.test(revertRes.stderr)) {
      await this.git(worktreePath, ['revert', '--abort']);
      revertRes = await this.git(worktreePath, [
        '-c',
        'user.name=aiu-spy',
        '-c',
        'user.email=aiu-spy@local',
        'revert',
        '--no-edit',
        resolvedCommit,
      ]);
    }
    if (revertRes.code !== 0) {
      await this.git(worktreePath, ['revert', '--abort']);
      throw new Error(
        `git revert ${resolvedCommit} failed: ${revertRes.stderr.trim() || revertRes.stdout.trim()}`,
      );
    }

    const revertSha = await this.headSha(worktreePath, 'HEAD');
    return { revertSha };
  }
}
