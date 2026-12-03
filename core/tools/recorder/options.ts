import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { isoPattern } from './commands.ts';

export const gold = fileURLToPath(new URL('../../../.gold', import.meta.url));
export const defaultDatabase = join(homedir(), '.aiu-spy/lark-chat-home/accounts/work/messages.db');

function validTime(value: string | undefined): value is string {
  if (!value || !isoPattern.test(value) || !Number.isFinite(Date.parse(value))) return false;
  // Date.parse rolls invalid calendar days and 24:00 into the next date.
  return new Date(Date.parse(value) + 8 * 3_600_000).toISOString().slice(0, 16) === value.slice(0, 16);
}

export function options(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: {
    start: { type: 'string' }, end: { type: 'string' }, out: { type: 'string' },
    candidates: { type: 'string' }, database: { type: 'string' }, 'dry-run': { type: 'boolean' },
  } });
  const { start, end } = values;
  if (!validTime(start) || !validTime(end) || Date.parse(start) >= Date.parse(end)) {
    throw new Error('Invalid +08:00 time window');
  }
  return {
    database: values.database ? resolve(values.database) : defaultDatabase,
    start, end, out: resolve(values.out ?? join(gold, 'bundles', start + '_' + end)),
    candidates: values.candidates ?? join(gold, 'candidates-' + end.slice(0, 10) + '.md'),
    explicitCandidates: values.candidates !== undefined,
    dryRun: values['dry-run'] ?? false,
  };
}
