import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { CommandRunner, RepairWorktreePort } from '../types.js';
import { createDefaultCommandRunner } from './codex.js';

export interface FileLockEntry {
  path: string;
  mode: string;
  blobSha: string;
}

export class GitWorktreeManager implements RepairWorktreePort {
  private readonly cmd: CommandRunner;

  constructor(cmd?: CommandRunner) {
    this.cmd = cmd ?? createDefaultCommandRunner();
  }

  private async git(
    cwd: string,
    args: string[],
    opts: { timeoutMs?: number; env?: Record<string, string | undefined> } = {},
  ) {
    return this.cmd.run('git', args, {
      cwd,
      timeoutMs: opts.timeoutMs ?? 60_000,
      env: opts.env,
    });
  }

  private async hasRef(cwd: string, ref: string): Promise<boolean> {
    const res = await this.git(cwd, ['rev-parse', '--verify', '--quiet', ref]);
    return res.code === 0;
  }

  private async hasOriginRemote(cwd: string): Promise<boolean> {
    const remotes = await this.git(cwd, ['remote']);
    if (remotes.code !== 0) return false;
    return remotes.stdout
      .split('\n')
      .map((s) => s.trim())
      .includes('origin');
  }

  private async resolveBaseRef(
    cwd: string,
    baseBranch: string,
    opts: { requireRemoteWhenOriginExists?: boolean } = {},
  ): Promise<{ ref: string | null; error?: string }> {
    const hasOrigin = await this.hasOriginRemote(cwd);
    if (hasOrigin) {
      if (await this.hasRef(cwd, `origin/${baseBranch}`)) {
        return { ref: `origin/${baseBranch}` };
      }
      if (opts.requireRemoteWhenOriginExists) {
        return {
          ref: null,
          error: `configured remote base ref origin/${baseBranch} could not be resolved`,
        };
      }
    }
    if (await this.hasRef(cwd, baseBranch)) {
      return { ref: baseBranch };
    }
    return { ref: 'HEAD' };
  }

  async fetch(repoPath: string): Promise<void> {
    const remotes = await this.git(repoPath, ['remote']);
    if (remotes.code !== 0 || !remotes.stdout.trim()) {
      return;
    }
    const res = await this.git(repoPath, ['fetch', '--prune'], { timeoutMs: 120_000 });
    if (res.code !== 0) {
      throw new Error(`git fetch failed in ${repoPath}: ${res.stderr.trim() || res.stdout.trim()}`);
    }
  }

  async create(repoPath: string, worktreePath: string, baseBranch: string, branchName: string): Promise<void> {
    mkdirSync(dirname(worktreePath), { recursive: true });
    const resolved = await this.resolveBaseRef(repoPath, baseBranch);
    const startPoint = resolved.ref ?? 'HEAD';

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

  /**
   * P1-01: When remote `origin` exists, REQUIRE `origin/<baseBranch>` to resolve instead of
   * silently falling back to a potentially stale local branch ref.
   */
  async rebaseDryRun(worktreePath: string, baseBranch: string): Promise<{ ok: boolean; conflicts: string[] }> {
    const resolved = await this.resolveBaseRef(worktreePath, baseBranch, {
      requireRemoteWhenOriginExists: true,
    });
    if (!resolved.ref) {
      return { ok: false, conflicts: [resolved.error ?? `origin/${baseBranch} not found`] };
    }
    const targetRef = resolved.ref;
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
    const resolved = await this.resolveBaseRef(worktreePath, baseBranch, {
      requireRemoteWhenOriginExists: true,
    });
    if (!resolved.ref) {
      return { ok: false, error: resolved.error ?? `origin/${baseBranch} not found` };
    }
    const res = await this.git(worktreePath, ['rebase', resolved.ref]);
    if (res.code === 0) {
      return { ok: true };
    }
    await this.git(worktreePath, ['rebase', '--abort']);
    return {
      ok: false,
      error: res.stderr.trim() || res.stdout.trim() || 'git rebase failed',
    };
  }

  /**
   * Returns true iff the resolved base branch ref is already an ancestor of `HEAD`
   * (i.e., the base branch has NOT moved ahead since this branch was created/rebased).
   */
  async isBaseUpToDate(worktreePath: string, baseBranch: string): Promise<boolean> {
    const resolved = await this.resolveBaseRef(worktreePath, baseBranch, {
      requireRemoteWhenOriginExists: true,
    });
    if (!resolved.ref) {
      return false;
    }
    const res = await this.git(worktreePath, ['merge-base', '--is-ancestor', resolved.ref, 'HEAD']);
    return res.code === 0;
  }

  /**
   * P0-04: Uses `-z` so non-ASCII and quoted paths are read verbatim without Git octal escaping.
   */
  private async listUntrackedFiles(worktreePath: string): Promise<string[]> {
    const res = await this.git(worktreePath, ['ls-files', '--others', '--exclude-standard', '-z']);
    if (res.code !== 0) return [];
    return res.stdout.split('\0').filter((s) => s.length > 0);
  }

  /**
   * P0-04: Materializes an immutable Git tree SHA representing the EXACT candidate tree
   * (`HEAD` + staged + unstaged + untracked non-ignored files) using a temporary `GIT_INDEX_FILE`
   * so the worktree's real index and working tree are NEVER mutated!
   */
  async snapshotCandidateTree(worktreePath: string): Promise<string> {
    const tmpDir = mkdtempSync(join(tmpdir(), 'aiu-spy-tree-'));
    const tmpIndex = join(tmpDir, 'index');
    try {
      const env = { GIT_INDEX_FILE: tmpIndex };
      // Seed temp index from HEAD (ignore if repo has no commits yet)
      await this.git(worktreePath, ['read-tree', 'HEAD'], { env });
      const addRes = await this.git(worktreePath, ['add', '-A'], { env });
      if (addRes.code !== 0) {
        throw new Error(`snapshotCandidateTree git add -A failed: ${addRes.stderr.trim()}`);
      }
      const treeRes = await this.git(worktreePath, ['write-tree'], { env });
      if (treeRes.code !== 0 || !treeRes.stdout.trim()) {
        throw new Error(`snapshotCandidateTree git write-tree failed: ${treeRes.stderr.trim()}`);
      }
      return treeRes.stdout.trim();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  /**
   * R3-02: Locks a file directly against a Git tree object via `git ls-tree -z <treeSha> -- <relPath>`,
   * capturing the exact Git `(path, mode, gitBlobSha)` WITHOUT following symlinks!
   * Replacing a `100644` regular test file with a `120000` symlink breaks BOTH mode and blobSha immediately!
   */
  async lockFileInTree(worktreePath: string, treeSha: string, relPath: string): Promise<FileLockEntry> {
    const res = await this.git(worktreePath, ['ls-tree', '-z', treeSha, '--', relPath]);
    if (res.code !== 0) {
      throw new Error(`git ls-tree failed for ${relPath}: ${res.stderr.trim()}`);
    }
    const entries = res.stdout.split('\0').filter((s) => s.length > 0);
    if (entries.length === 0) {
      throw new Error(`Locked file does not exist in Git tree ${treeSha.slice(0, 12)}: ${relPath}`);
    }
    // Format: `<mode> <type> <sha>\t<path>`
    const entry = entries[0]!;
    const tabIdx = entry.indexOf('\t');
    if (tabIdx <= 0) {
      throw new Error(`Malformed git ls-tree output for ${relPath}`);
    }
    const metaParts = entry.slice(0, tabIdx).trim().split(/\s+/);
    const entryPath = entry.slice(tabIdx + 1);
    const mode = metaParts[0] ?? '';
    const objType = metaParts[1] ?? '';
    const blobSha = metaParts[2] ?? '';
    if (objType !== 'blob' || !mode || !/^[0-9a-f]{40}$/i.test(blobSha) || entryPath !== relPath) {
      throw new Error(`Locked entry is not a valid blob (${mode} ${objType}) for ${relPath}`);
    }
    return { path: relPath, mode, blobSha };
  }

  /**
   * P0-04 / R3-02: Computes exact Git `(path, mode, gitBlobSha)` lock for a red test file
   * via candidate tree snapshot + `git ls-tree -z` (NEVER `fs.stat` following symlinks!).
   */
  async lockFile(worktreePath: string, relPath: string): Promise<FileLockEntry> {
    const treeSha = await this.snapshotCandidateTree(worktreePath);
    return this.lockFileInTree(worktreePath, treeSha, relPath);
  }

  /**
   * R3-01: Generates exact Git diff directly between `baseSha` and immutable `candidateTreeSha`
   * using `git diff --binary --full-index -M` (preserving `100755`, `120000` symlinks, binary patches,
   * renames, and all untracked files materialized inside `candidateTreeSha` — ZERO synthesized text!).
   */
  async diffTrees(
    worktreePath: string,
    baseSha: string,
    candidateTreeSha: string,
  ): Promise<{ files: number; insertions: number; deletions: number; changedFiles: string[]; diff: string }> {
    const [numstatRes, nameStatusRes, diffRes] = await Promise.all([
      this.git(worktreePath, ['diff', '--numstat', '-M', '-z', baseSha, candidateTreeSha]),
      this.git(worktreePath, ['diff', '--name-status', '-M', '-z', baseSha, candidateTreeSha]),
      this.git(worktreePath, ['diff', '--binary', '--full-index', '-M', baseSha, candidateTreeSha]),
    ]);
    if (diffRes.code !== 0) {
      throw new Error(`git diff ${baseSha} ${candidateTreeSha} failed: ${diffRes.stderr.trim()}`);
    }

    const changedSet = new Set<string>();
    const nsTokens = nameStatusRes.stdout.split('\0');
    let nsi = 0;
    while (nsi < nsTokens.length) {
      const st = nsTokens[nsi++];
      if (!st) continue;
      if (st.startsWith('R') || st.startsWith('C')) {
        const oldP = nsTokens[nsi++];
        const newP = nsTokens[nsi++];
        if (oldP) changedSet.add(oldP);
        if (newP) changedSet.add(newP);
      } else {
        const p = nsTokens[nsi++];
        if (p) changedSet.add(p);
      }
    }

    let insertions = 0;
    let deletions = 0;
    const numTokens = numstatRes.stdout.split('\0');
    let ni = 0;
    while (ni < numTokens.length) {
      const rec = numTokens[ni++];
      if (!rec) continue;
      const parts = rec.split('\t');
      if (parts.length < 3) continue;
      const ins = Number.parseInt(parts[0] ?? '0', 10);
      const del = Number.parseInt(parts[1] ?? '0', 10);
      if (!Number.isNaN(ins)) insertions += ins;
      if (!Number.isNaN(del)) deletions += del;
      const inlinePath = parts.slice(2).join('\t');
      if (inlinePath === '') {
        ni += 2;
      }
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

  /**
   * R3-01: Commits the EXACT reviewed immutable Git tree object onto `HEAD` using `git commit-tree`
   * and updates the branch & working tree to that exact commit (`git reset --hard`), guaranteeing
   * no pre-commit formatter or intervening edit can alter the shipped tree after review!
   */
  async commitTree(worktreePath: string, treeSha: string, message: string): Promise<string> {
    const currentTree = await this.headSha(worktreePath, 'HEAD^{tree}');
    if (currentTree === treeSha) {
      return this.headSha(worktreePath, 'HEAD');
    }
    const parentSha = await this.headSha(worktreePath, 'HEAD');
    let commitRes = await this.git(worktreePath, ['commit-tree', treeSha, '-p', parentSha, '-m', message]);
    if (commitRes.code !== 0 && /user\.name|user\.email|Author identity/i.test(commitRes.stderr)) {
      commitRes = await this.git(worktreePath, [
        '-c',
        'user.name=aiu-spy',
        '-c',
        'user.email=aiu-spy@local',
        'commit-tree',
        treeSha,
        '-p',
        parentSha,
        '-m',
        message,
      ]);
    }
    if (commitRes.code !== 0 || !commitRes.stdout.trim()) {
      throw new Error(`git commit-tree ${treeSha} failed: ${commitRes.stderr.trim() || commitRes.stdout.trim()}`);
    }
    const newCommitSha = commitRes.stdout.trim();
    const resetRes = await this.git(worktreePath, ['reset', '--hard', newCommitSha]);
    if (resetRes.code !== 0) {
      throw new Error(`git reset --hard ${newCommitSha} failed: ${resetRes.stderr.trim()}`);
    }
    // Remove any unreviewed untracked files created after `snapshotCandidateTree` so worktree matches exact reviewed tree!
    await this.git(worktreePath, ['clean', '-fd']);
    const verifyTree = await this.headSha(worktreePath, 'HEAD^{tree}');
    if (verifyTree !== treeSha) {
      throw new Error(`Committed tree mismatch: expected ${treeSha}, got ${verifyTree}`);
    }
    return newCommitSha;
  }

  /**
   * R4-14 / R4-16: Resolves the canonical repository root path that owns `worktreePath`
   * using `git rev-parse --git-common-dir`. Returns `null` if not a valid Git checkout.
   */
  async resolveRepoRoot(worktreePath: string): Promise<string | null> {
    if (!existsSync(worktreePath)) return null;
    const res = await this.git(worktreePath, ['rev-parse', '--git-common-dir']);
    if (res.code !== 0 || !res.stdout.trim()) {
      return null;
    }
    const rawCommon = res.stdout.trim();
    const absCommon = isAbsolute(rawCommon) ? rawCommon : resolve(worktreePath, rawCommon);
    let canonCommon = absCommon;
    try {
      canonCommon = realpathSync(absCommon);
    } catch {
      canonCommon = resolve(absCommon);
    }
    if (canonCommon.endsWith('/.git') || canonCommon.endsWith('\\.git')) {
      const parent = dirname(canonCommon);
      try {
        return realpathSync(parent);
      } catch {
        return parent;
      }
    }
    return canonCommon;
  }

  /**
   * Canonicalizes a path that may not currently exist on disk by resolving its deepest
   * existing ancestor via `realpathSync` (handles macOS `/var` -> `/private/var` symlinks).
   */
  private canonicalizeMaybeMissingPath(targetPath: string): string {
    const norm = resolve(targetPath);
    const trailing: string[] = [];
    let cur = norm;
    while (!existsSync(cur)) {
      const parent = dirname(cur);
      if (parent === cur) break;
      trailing.unshift(cur.slice(parent.length).replace(/^[/\\]+/, ''));
      cur = parent;
    }
    let base = cur;
    if (existsSync(cur)) {
      try {
        base = realpathSync(cur);
      } catch {
        base = cur;
      }
    }
    return trailing.length > 0 ? join(base, ...trailing) : base;
  }

  /**
   * R4-16: If `missingWorktreePath` no longer exists on disk (e.g. manually `rm -rf`'d),
   * inspects `git worktree list --porcelain` & `.git/worktrees` and removes ONLY that
   * specific stale missing-path registration so `git worktree add` succeeds without touching
   * any other worktree!
   */
  async pruneStaleWorktreeRegistration(repoPath: string, missingWorktreePath: string): Promise<boolean> {
    if (existsSync(missingWorktreePath)) return false;

    const targetNorm = resolve(missingWorktreePath);
    const targetCanon = this.canonicalizeMaybeMissingPath(missingWorktreePath);

    const listRes = await this.git(repoPath, ['worktree', 'list', '--porcelain']);
    if (listRes.code !== 0) return false;

    const blocks = listRes.stdout.split(/\n\n+/);
    let matchedStale = false;
    for (const block of blocks) {
      const wtLine = block.split('\n').find((l) => l.startsWith('worktree '));
      if (!wtLine) continue;
      const registeredPath = wtLine.slice('worktree '.length).trim();
      const regNorm = resolve(registeredPath);
      const regCanon = this.canonicalizeMaybeMissingPath(registeredPath);
      if (
        (regNorm === targetNorm || regNorm === targetCanon || regCanon === targetNorm || regCanon === targetCanon) &&
        !existsSync(registeredPath)
      ) {
        matchedStale = true;
        break;
      }
    }
    if (!matchedStale) return false;

    // Remove ONLY the matching `.git/worktrees/<entry>` admin directory when identifiable
    const commonRes = await this.git(repoPath, ['rev-parse', '--git-common-dir']);
    if (commonRes.code === 0 && commonRes.stdout.trim()) {
      const rawCommon = commonRes.stdout.trim();
      const absCommon = isAbsolute(rawCommon) ? rawCommon : resolve(repoPath, rawCommon);
      const wtAdminRoot = join(absCommon, 'worktrees');
      if (existsSync(wtAdminRoot)) {
        try {
          for (const entry of readdirSync(wtAdminRoot)) {
            const entryDir = join(wtAdminRoot, entry);
            const gitdirFile = join(entryDir, 'gitdir');
            if (!existsSync(gitdirFile)) continue;
            const recordedGitdir = readFileSync(gitdirFile, 'utf8').trim();
            const absGitdir = isAbsolute(recordedGitdir)
              ? resolve(recordedGitdir)
              : resolve(entryDir, recordedGitdir);
            const recordedWtNorm = dirname(absGitdir);
            const recordedWtCanon = this.canonicalizeMaybeMissingPath(recordedWtNorm);
            if (
              recordedWtNorm === targetNorm ||
              recordedWtNorm === targetCanon ||
              recordedWtCanon === targetNorm ||
              recordedWtCanon === targetCanon
            ) {
              rmSync(entryDir, { recursive: true, force: true });
              return true;
            }
          }
        } catch {
          // fall through to `git worktree prune`
        }
      }
    }

    const pruneRes = await this.git(repoPath, ['worktree', 'prune']);
    return pruneRes.code === 0;
  }

  /**
   * R4-16: Returns true iff local branch ref `refs/heads/<branchName>` already exists in `repoPath`.
   */
  async branchExists(repoPath: string, branchName: string): Promise<boolean> {
    const clean = branchName.trim().replace(/^refs\/heads\//, '');
    if (!clean) return false;
    const res = await this.git(repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${clean}`]);
    return res.code === 0;
  }

  /**
   * R3-20 / R4-16: Recreates a missing worktree & branch pinned at an exact verified commit SHA,
   * automatically pruning a specific stale missing-path Git worktree registration first if needed.
   * Safe by default (`forceBranch` defaults to `false`, NEVER silently running `-B`!):
   * - If `branchName` does not exist -> `git worktree add -b <branchName> <worktreePath> <commitSha>`.
   * - If `branchName` exists at exact `commitSha` -> `git worktree add <worktreePath> <branchName>` (no rewind).
   * - If `branchName` exists at a different tip -> throws `branch_tip_diverged:...` unless `opts.forceBranch === true`.
   */
  async createAtCommit(
    repoPath: string,
    worktreePath: string,
    branchName: string,
    commitSha: string,
    opts: { forceBranch?: boolean } = {},
  ): Promise<void> {
    await this.pruneStaleWorktreeRegistration(repoPath, worktreePath);
    mkdirSync(dirname(worktreePath), { recursive: true });
    const verify = await this.git(repoPath, ['rev-parse', '--verify', '--quiet', `${commitSha}^{commit}`]);
    if (verify.code !== 0) {
      throw new Error(`Saved commit not found in repo: ${commitSha}`);
    }
    const resolvedSha = verify.stdout.trim();
    const cleanBranch = branchName.trim().replace(/^refs\/heads\//, '');
    const exists = await this.branchExists(repoPath, cleanBranch);

    if (!exists) {
      const res = await this.git(repoPath, ['worktree', 'add', '-b', cleanBranch, worktreePath, resolvedSha]);
      if (res.code !== 0) {
        throw new Error(`git worktree add -b ${cleanBranch} at ${resolvedSha} failed: ${res.stderr.trim()}`);
      }
      return;
    }

    const tip = await this.headSha(repoPath, `refs/heads/${cleanBranch}`);
    if (tip === resolvedSha) {
      const res = await this.git(repoPath, ['worktree', 'add', worktreePath, cleanBranch]);
      if (res.code !== 0) {
        throw new Error(`git worktree add ${worktreePath} ${cleanBranch} failed: ${res.stderr.trim()}`);
      }
      return;
    }

    if (opts.forceBranch !== true) {
      throw new Error(`branch_tip_diverged:${cleanBranch}:tip=${tip}:expected=${resolvedSha}`);
    }

    const res = await this.git(repoPath, ['worktree', 'add', '-B', cleanBranch, worktreePath, resolvedSha]);
    if (res.code !== 0) {
      throw new Error(`git worktree add -B ${cleanBranch} at ${resolvedSha} failed: ${res.stderr.trim()}`);
    }
  }

  /**
   * R3-20: Reconciles a diverged/dirty worktree back to an exact verified commit SHA.
   */
  async resetHard(worktreePath: string, commitSha: string): Promise<void> {
    const res = await this.git(worktreePath, ['reset', '--hard', commitSha]);
    if (res.code !== 0) {
      throw new Error(`git reset --hard ${commitSha} failed: ${res.stderr.trim()}`);
    }
    await this.git(worktreePath, ['clean', '-fd']);
  }

  /**
   * R3-17 / R4-14: Returns the current checked-out branch name for an existing worktree (`HEAD` if detached).
   */
  async currentBranch(worktreePath: string): Promise<string> {
    const res = await this.git(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (res.code !== 0) {
      throw new Error(`git rev-parse --abbrev-ref HEAD failed: ${res.stderr.trim()}`);
    }
    return res.stdout.trim();
  }

  /**
   * R4-14: Checks out an existing named branch inside a clean detached worktree.
   */
  async checkoutBranch(worktreePath: string, branchName: string): Promise<void> {
    const res = await this.git(worktreePath, ['checkout', branchName]);
    if (res.code !== 0) {
      throw new Error(`git checkout ${branchName} failed: ${res.stderr.trim()}`);
    }
  }

  /**
   * P0-04: Returns EVERY file changed relative to `baseSha` using NUL-delimited `-z` output:
   * committed changes since `baseSha`, staged/unstaged modifications, BOTH old and new paths
   * of renames/copies, AND untracked files (preserving exact UTF-8 / non-ASCII paths).
   */
  async changedFilesSince(worktreePath: string, baseSha: string): Promise<string[]> {
    const files = new Set<string>();

    const diffRes = await this.git(worktreePath, ['diff', '--name-status', '-M', '-z', baseSha]);
    if (diffRes.code !== 0) {
      throw new Error(`git diff --name-status -z ${baseSha} failed: ${diffRes.stderr.trim()}`);
    }

    const tokens = diffRes.stdout.split('\0');
    let i = 0;
    while (i < tokens.length) {
      const status = tokens[i++];
      if (!status) continue;
      if (status.startsWith('R') || status.startsWith('C')) {
        const oldPath = tokens[i++];
        const newPath = tokens[i++];
        if (oldPath) files.add(oldPath);
        if (newPath) files.add(newPath);
      } else {
        const filePath = tokens[i++];
        if (filePath) files.add(filePath);
      }
    }

    const untracked = await this.listUntrackedFiles(worktreePath);
    for (const f of untracked) {
      files.add(f);
    }

    return [...files].sort();
  }

  /**
   * P0-04: Returns full diff stat + COMPLETE unified diff (including full contents of untracked files)
   * for the entire candidate tree against `baseSha`, using `-z` for non-ASCII path safety.
   */
  async diffStatSince(
    worktreePath: string,
    baseSha: string,
  ): Promise<{ files: number; insertions: number; deletions: number; changedFiles: string[]; diff: string }> {
    const [numstatRes, diffRes, allChanged, untracked] = await Promise.all([
      this.git(worktreePath, ['diff', '--numstat', '-M', '-z', baseSha]),
      this.git(worktreePath, ['diff', '-M', baseSha]),
      this.changedFilesSince(worktreePath, baseSha),
      this.listUntrackedFiles(worktreePath),
    ]);

    let insertions = 0;
    let deletions = 0;
    const trackedSet = new Set<string>();

    // Parse `git diff --numstat -M -z`:
    // Regular entry: `<ins>\t<del>\t<path>\0`
    // Rename entry: `<ins>\t<del>\t\0<old_path>\0<new_path>\0`
    const numTokens = numstatRes.stdout.split('\0');
    let idx = 0;
    while (idx < numTokens.length) {
      const rec = numTokens[idx++];
      if (!rec) continue;
      const parts = rec.split('\t');
      if (parts.length < 3) continue;
      const ins = Number.parseInt(parts[0] ?? '0', 10);
      const del = Number.parseInt(parts[1] ?? '0', 10);
      if (!Number.isNaN(ins)) insertions += ins;
      if (!Number.isNaN(del)) deletions += del;
      const inlinePath = parts.slice(2).join('\t');
      if (inlinePath === '') {
        const oldPath = numTokens[idx++];
        const newPath = numTokens[idx++];
        if (oldPath) trackedSet.add(oldPath);
        if (newPath) trackedSet.add(newPath);
      } else {
        trackedSet.add(inlinePath);
      }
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
      const resolved = await this.resolveBaseRef(worktreePath, ref);
      ref = resolved.ref ?? 'HEAD';
    }
    return this.diffStatSince(worktreePath, ref ?? 'HEAD');
  }

  /**
   * P0-04: Uses `git status --porcelain=v1 -z -uall` so non-ASCII and quoted paths are never escaped.
   */
  async changedFiles(worktreePath: string): Promise<string[]> {
    const res = await this.git(worktreePath, ['status', '--porcelain=v1', '-z', '-uall']);
    if (res.code !== 0) {
      throw new Error(`git status -z failed: ${res.stderr.trim()}`);
    }
    const files = new Set<string>();
    const tokens = res.stdout.split('\0');
    let i = 0;
    while (i < tokens.length) {
      const entry = tokens[i++];
      if (!entry || entry.length < 4) continue;
      const x = entry[0] ?? ' ';
      const y = entry[1] ?? ' ';
      const pathPart = entry.slice(3);
      if (pathPart) files.add(pathPart);
      if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
        const origPath = tokens[i++];
        if (origPath) files.add(origPath);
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
    const res = await this.git(worktreePath, ['push', '-u', 'origin', branch], { timeoutMs: 120_000 });
    if (res.code !== 0) {
      throw new Error(`git push failed: ${res.stderr.trim() || res.stdout.trim()}`);
    }
  }

  /**
   * P1-01: Pushes an explicit reviewed SHA as the refspec source to `refs/heads/<branch>`
   * so detached/moved local branch names can NEVER push an unreviewed commit.
   */
  async pushRefspec(worktreePath: string, sha: string, branch: string): Promise<void> {
    const cleanSha = sha.trim();
    const cleanBranch = branch.trim().replace(/^refs\/heads\//, '');
    if (!cleanSha || !cleanBranch) {
      throw new Error('pushRefspec requires non-empty sha and branch');
    }
    const res = await this.git(
      worktreePath,
      ['push', 'origin', `${cleanSha}:refs/heads/${cleanBranch}`],
      { timeoutMs: 120_000 },
    );
    if (res.code !== 0 || res.timedOut) {
      // R4-08: Preserve `timedOut` & `pushAttempted` on thrown error so `execute.ts` runs remote readback
      // and classifies post-push ambiguity as `UnknownOutcomeError` instead of ordinary failure!
      const err = new Error(
        res.timedOut
          ? `git push refspec timed out: ${res.stderr.trim() || res.stdout.trim()}`
          : `git push refspec failed: ${res.stderr.trim() || res.stdout.trim()}`,
      ) as Error & { timedOut?: boolean; pushAttempted?: boolean };
      if (res.timedOut) {
        err.timedOut = true;
      }
      err.pushAttempted = true;
      throw err;
    }
  }

  /**
   * P1-01: Queries remote destination SHA via `git ls-remote origin refs/heads/<branch>`.
   */
  async remoteHeadSha(worktreePath: string, branch: string): Promise<string | null> {
    const cleanBranch = branch.trim().replace(/^refs\/heads\//, '');
    const res = await this.git(
      worktreePath,
      ['ls-remote', 'origin', `refs/heads/${cleanBranch}`],
      { timeoutMs: 30_000 },
    );
    if (res.code !== 0) {
      throw new Error(`git ls-remote failed: ${res.stderr.trim() || res.stdout.trim()}`);
    }
    const firstLine = res.stdout
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean);
    if (!firstLine) return null;
    const sha = firstLine.split(/\s+/)[0]?.trim();
    return sha && /^[0-9a-f]{40}$/i.test(sha) ? sha : null;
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
