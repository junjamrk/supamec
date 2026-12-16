#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..', '..');

function xmlEscape(val) {
  return String(val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function renderLaunchAgentPlist(opts = {}) {
  const repoRoot = resolve(opts.repoRoot ?? REPO_ROOT);
  const stateDir = resolve(
    opts.stateDir ??
      (process.env.SUPAMEC_HOME?.trim()
        ? process.env.SUPAMEC_HOME.trim().replace(/^~(?=\/|$)/, homedir())
        : join(homedir(), '.supamec')),
  );
  const nodeBin = resolve(opts.nodeBin ?? process.execPath);
  const nodeDir = dirname(nodeBin);
  const mainJs = join(repoRoot, 'engine', 'dist', 'src', 'main.js');
  const logsDir = join(stateDir, 'logs');
  const stdoutLog = join(logsDir, 'engine.stdout.log');
  const stderrLog = join(logsDir, 'engine.stderr.log');

  const pathEntries = Array.from(
    new Set([
      nodeDir,
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
      ...(opts.extraPathEntries ?? []),
    ]),
  ).filter(Boolean);
  const pathEnv = pathEntries.join(delimiter);

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.supamec.engine</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(nodeBin)}</string>
    <string>${xmlEscape(mainJs)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(repoRoot)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(stdoutLog)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(stderrLog)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>SUPAMEC_HOME</key>
    <string>${xmlEscape(stateDir)}</string>
    <key>PATH</key>
    <string>${xmlEscape(pathEnv)}</string>
  </dict>
</dict>
</plist>
`;

  return { xml, repoRoot, stateDir, logsDir, nodeBin, mainJs };
}

const isDirect =
  Boolean(process.argv[1]) && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);

if (isDirect) {
  let outPath = join(REPO_ROOT, 'launchd', 'com.supamec.engine.plist');
  let stateDir;
  let noMkdir = false;
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if ((argv[i] === '--out' || argv[i] === '-o') && argv[i + 1]) {
      outPath = resolve(argv[++i]);
    } else if (argv[i] === '--state-dir' && argv[i + 1]) {
      stateDir = resolve(argv[++i]);
    } else if (argv[i] === '--no-mkdir') {
      noMkdir = true;
    }
  }
  const rendered = renderLaunchAgentPlist({ stateDir });
  if (!noMkdir) {
    try {
      mkdirSync(rendered.logsDir, { recursive: true });
    } catch {
      // ignore if home dir is sandboxed during build
    }
  }
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, rendered.xml, 'utf8');
  if (!noMkdir) {
    process.stdout.write(`[launchd:render] wrote ${outPath} (SUPAMEC_HOME=${rendered.stateDir})\n`);
  }
}
