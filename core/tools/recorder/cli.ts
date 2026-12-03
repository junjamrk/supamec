import { record } from './record.ts';

try {
  await record(process.argv.slice(2));
} catch (error) {
  const safe = ['Invalid +08:00 time window', 'Window has not ended', 'Candidates unavailable',
    'Output directory in use', 'Command rejected by recorder allowlist'];
  const message = error instanceof Error && safe.includes(error.message) ? error.message : 'Recorder failed';
  console.error(message);
  process.exitCode = 1;
}
