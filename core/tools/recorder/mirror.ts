import { copyFileSync, rmSync, statSync } from 'node:fs';

const members = ['', '-wal', '-shm'];
function signature(file: string): string | null {
  const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') : null;
}

export function copyMirrorSnapshot(source: string, copy: string): boolean {
  const before = members.map(suffix => signature(source + suffix));
  if (before[0] === null) throw new Error('Mirror unavailable');
  try {
    for (const [i, suffix] of members.entries()) {
      if (before[i] !== null) copyFileSync(source + suffix, copy + suffix);
      else rmSync(copy + suffix, { force: true });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  return members.every((suffix, i) => before[i] === signature(source + suffix));
}

