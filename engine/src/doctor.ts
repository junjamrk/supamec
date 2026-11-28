import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import {
  expandHome,
  getDefaultStateDir,
  ReposConfigSchema,
  TriggersConfigSchema,
} from './config.js';

export type DoctorStatus = 'ok' | 'warn' | 'fail';
export type DoctorCategory = 'runtime' | 'cli' | 'ear' | 'skills' | 'config' | 'packaging';

export interface DoctorCheckItem {
  id: string;
  category: DoctorCategory;
  status: DoctorStatus;
  summary: string;
  detail?: string;
  remediation?: string;
}

export interface InitStateResult {
  stateDir: string;
  createdDirs: string[];
  copiedFiles: string[];
  preservedFiles: string[];
}

export interface ProbeResult {
  ok: boolean;
  path?: string;
  version?: string;
}

export interface DoctorOptions {
  stateDir?: string;
  repoRoot?: string;
  init?: boolean;
  nodeVersion?: string;
  probeCommand?: (bin: string, versionArgs?: string[]) => ProbeResult;
  probePythonImports?: (pythonBin: string, modules: string[]) => Record<string, boolean>;
}

export interface DoctorReport {
  ok: boolean;
  stateDir: string;
  repoRoot: string;
  initResult?: InitStateResult;
  checks: DoctorCheckItem[];
  summary: {
    ok: number;
    warn: number;
    fail: number;
  };
}

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

export function resolveRepoRootFromModule(dir: string = MODULE_DIR): string {
  for (const rel of [join('..', '..'), join('..', '..', '..'), '..']) {
    const candidate = resolve(dir, rel);
    if (
      existsSync(join(candidate, 'package.json')) &&
      existsSync(join(candidate, 'config', 'triggers.example.yaml'))
    ) {
      return candidate;
    }
  }
  return resolve(dir, '..', '..');
}

const REQUIRED_STATE_SUBDIRS = ['logs', 'ctx', 'meetings', 'worktrees', 'memory'] as const;

const SKILL_ALIASES: Record<string, string[]> = {
  'grill-with-docs': ['grilling'],
};

const EXPECTED_SKILLS = [
  'diagnosing-bugs',
  'tdd',
  'code-review',
  'pr',
  'grill-with-docs',
] as const;

function defaultProbeCommand(bin: string, versionArgs: string[] = ['--version']): ProbeResult {
  if (bin.includes('/')) {
    if (!existsSync(bin)) return { ok: false };
    const ver = spawnSync(bin, versionArgs, { encoding: 'utf8', timeout: 5_000 });
    const firstLine = ((ver.stdout || ver.stderr || '').split(/\r?\n/)[0] ?? '').trim();
    return { ok: true, path: bin, version: firstLine || undefined };
  }
  const whichRes = spawnSync('/usr/bin/which', [bin], { encoding: 'utf8', timeout: 3_000 });
  const resolvedPath = (whichRes.stdout || '').trim().split(/\r?\n/)[0]?.trim();
  if (whichRes.status !== 0 || !resolvedPath) {
    return { ok: false };
  }
  const ver = spawnSync(resolvedPath, versionArgs, { encoding: 'utf8', timeout: 5_000 });
  const firstLine = ((ver.stdout || ver.stderr || '').split(/\r?\n/)[0] ?? '').trim();
  return { ok: true, path: resolvedPath, version: firstLine || undefined };
}

function defaultProbePythonImports(pythonBin: string, modules: string[]): Record<string, boolean> {
  const script = [
    'import importlib.util, json, sys',
    'mods = sys.argv[1:]',
    'print(json.dumps({m: importlib.util.find_spec(m) is not None for m in mods}))',
  ].join('; ');
  const res = spawnSync(pythonBin, ['-c', script, ...modules], {
    encoding: 'utf8',
    timeout: 8_000,
  });
  if (res.status !== 0) {
    return Object.fromEntries(modules.map((m) => [m, false]));
  }
  try {
    const parsed = JSON.parse((res.stdout || '').trim()) as Record<string, unknown>;
    return Object.fromEntries(modules.map((m) => [m, Boolean(parsed[m])]));
  } catch {
    return Object.fromEntries(modules.map((m) => [m, false]));
  }
}

export function initStateDir(opts: { stateDir?: string; repoRoot?: string } = {}): InitStateResult {
  const stateDir = resolve(expandHome(opts.stateDir ?? getDefaultStateDir()));
  const repoRoot = resolve(opts.repoRoot ?? resolveRepoRootFromModule());
  const createdDirs: string[] = [];
  const copiedFiles: string[] = [];
  const preservedFiles: string[] = [];

  if (!existsSync(stateDir)) {
    mkdirSync(stateDir, { recursive: true });
    createdDirs.push(stateDir);
  }
  for (const sub of REQUIRED_STATE_SUBDIRS) {
    const p = join(stateDir, sub);
    if (!existsSync(p)) {
      mkdirSync(p, { recursive: true });
      createdDirs.push(p);
    }
  }

  const configPairs: Array<{ src: string; dest: string }> = [
    {
      src: join(repoRoot, 'config', 'repos.example.yaml'),
      dest: join(stateDir, 'repos.yaml'),
    },
    {
      src: join(repoRoot, 'config', 'triggers.example.yaml'),
      dest: join(stateDir, 'triggers.yaml'),
    },
  ];
  for (const { src, dest } of configPairs) {
    if (existsSync(dest)) {
      preservedFiles.push(dest);
    } else if (existsSync(src)) {
      copyFileSync(src, dest);
      copiedFiles.push(dest);
    }
  }

  const userMemoryPath = join(stateDir, 'memory', 'USER.md');
  if (existsSync(userMemoryPath)) {
    preservedFiles.push(userMemoryPath);
  } else {
    writeFileSync(
      userMemoryPath,
      '# USER Style & Preferences\n\n- 保持结论先行、简洁直接。\n',
      'utf8',
    );
    copiedFiles.push(userMemoryPath);
  }

  return { stateDir, createdDirs, copiedFiles, preservedFiles };
}

function parseNodeMajor(verStr: string): number {
  const clean = verStr.trim().replace(/^v/i, '');
  const major = Number(clean.split('.')[0]);
  return Number.isFinite(major) ? major : 0;
}

export function runDoctorSync(opts: DoctorOptions = {}): DoctorReport {
  const repoRoot = resolve(opts.repoRoot ?? resolveRepoRootFromModule());
  const stateDir = resolve(expandHome(opts.stateDir ?? getDefaultStateDir()));
  const probe = opts.probeCommand ?? defaultProbeCommand;
  const probePy = opts.probePythonImports ?? defaultProbePythonImports;

  let initResult: InitStateResult | undefined;
  if (opts.init) {
    initResult = initStateDir({ stateDir, repoRoot });
  }

  const checks: DoctorCheckItem[] = [];

  // 1. Node >= 24
  const nodeVer = opts.nodeVersion ?? process.version;
  const nodeMajor = parseNodeMajor(nodeVer);
  checks.push(
    nodeMajor >= 24
      ? {
          id: 'node',
          category: 'runtime',
          status: 'ok',
          summary: `Node.js ${nodeVer} (>= 24.0.0, built-in node:sqlite ready)`,
        }
      : {
          id: 'node',
          category: 'runtime',
          status: 'fail',
          summary: `Node.js ${nodeVer} below required >= 24.0.0`,
          remediation: 'Install Node.js 24+ so built-in node:sqlite is available.',
        },
  );

  // 2. Compiled engine entrypoint
  const mainJs = join(repoRoot, 'engine', 'dist', 'src', 'main.js');
  checks.push(
    existsSync(mainJs)
      ? {
          id: 'engine_dist',
          category: 'runtime',
          status: 'ok',
          summary: `Built engine entrypoint present (${mainJs})`,
        }
      : {
          id: 'engine_dist',
          category: 'runtime',
          status: 'fail',
          summary: `Missing compiled engine entrypoint (${mainJs})`,
          remediation: 'Run `npm run build` in repository root.',
        },
  );

  // 3. Core CLI binaries: codex, lark-cli, gh, swift, python3, tailscale
  const codexProbe = probe('codex', ['--version']);
  checks.push(
    codexProbe.ok
      ? {
          id: 'codex',
          category: 'cli',
          status: 'ok',
          summary: `codex CLI found (${codexProbe.version ?? codexProbe.path})`,
        }
      : {
          id: 'codex',
          category: 'cli',
          status: 'warn',
          summary: 'codex CLI not found in PATH',
          remediation: 'Install `@openai/codex` and sign in with `codex login`.',
        },
  );

  const larkProbe = probe('lark-cli', ['--version']);
  checks.push(
    larkProbe.ok
      ? {
          id: 'lark_cli',
          category: 'cli',
          status: 'ok',
          summary: `lark-cli found (${larkProbe.version ?? larkProbe.path})`,
        }
      : {
          id: 'lark_cli',
          category: 'cli',
          status: 'warn',
          summary: 'lark-cli not found in PATH',
          remediation: 'Install `lark-cli` and authenticate via `lark-cli auth login`.',
        },
  );

  const ghProbe = probe('gh', ['--version']);
  checks.push(
    ghProbe.ok
      ? {
          id: 'gh',
          category: 'cli',
          status: 'ok',
          summary: `GitHub CLI found (${ghProbe.version ?? ghProbe.path})`,
        }
      : {
          id: 'gh',
          category: 'cli',
          status: 'warn',
          summary: 'gh CLI not found in PATH (Draft PR operations require gh or custom pr_create)',
          remediation: 'Install GitHub CLI (`brew install gh && gh auth login`) or customize `defaults.pr_create` in `~/.aiu-spy/repos.yaml`.',
        },
  );

  const swiftProbe = probe('swift', ['--version']);
  checks.push(
    swiftProbe.ok
      ? {
          id: 'swift',
          category: 'cli',
          status: 'ok',
          summary: `Swift toolchain found (${swiftProbe.version ?? swiftProbe.path})`,
        }
      : {
          id: 'swift',
          category: 'cli',
          status: 'warn',
          summary: 'Swift toolchain not found (needed to build SpyMac)',
          remediation: 'Install Xcode Command Line Tools (`xcode-select --install`).',
        },
  );

  const tailscaleProbe = (() => {
    const fromPath = probe('tailscale', ['--version']);
    if (fromPath.ok) return fromPath;
    return probe('/Applications/Tailscale.app/Contents/MacOS/Tailscale', ['--version']);
  })();
  checks.push(
    tailscaleProbe.ok
      ? {
          id: 'tailscale',
          category: 'cli',
          status: 'ok',
          summary: `Tailscale CLI found (${tailscaleProbe.version ?? tailscaleProbe.path})`,
        }
      : {
          id: 'tailscale',
          category: 'cli',
          status: 'warn',
          summary: 'Tailscale CLI not found (optional for mobile PWA remote access)',
          remediation: 'Install Tailscale.app and enable `tailscale serve` if iPhone PWA access is needed.',
        },
  );

  // 4. Python + ear/.venv + ASR deps + audiotee
  const venvPy = join(repoRoot, 'ear', '.venv', 'bin', 'python');
  const sysPyProbe = probe('python3', ['--version']);
  const earPython = existsSync(venvPy) ? venvPy : sysPyProbe.path;
  const asrModules = ['sherpa_onnx', 'mlx_whisper', 'sounddevice'];
  if (!earPython) {
    checks.push({
      id: 'ear_python',
      category: 'ear',
      status: 'warn',
      summary: 'python3 not found for spy-ear audio pipeline',
      remediation: 'Install Python 3.11+ and create `ear/.venv`.',
    });
  } else {
    const modMap = probePy(earPython, asrModules);
    const missingMods = asrModules.filter((m) => !modMap[m]);
    const hasAsrBackend = Boolean(modMap.sherpa_onnx || modMap.mlx_whisper);
    const hasMic = Boolean(modMap.sounddevice);
    checks.push(
      hasAsrBackend && hasMic
        ? {
            id: 'ear_asr_deps',
            category: 'ear',
            status: 'ok',
            summary: `spy-ear Python ASR ready via ${existsSync(venvPy) ? 'ear/.venv' : 'python3'} (missing optional: ${missingMods.join(', ') || 'none'})`,
          }
        : {
            id: 'ear_asr_deps',
            category: 'ear',
            status: 'warn',
            summary: `spy-ear ASR packages incomplete in ${existsSync(venvPy) ? 'ear/.venv' : 'python3'} (missing: ${missingMods.join(', ')})`,
            remediation:
              'Run `python3 -m venv ear/.venv && ear/.venv/bin/pip install sherpa-onnx mlx-whisper sounddevice numpy` to enable S4 live meeting transcription.',
          },
    );
  }

  const audioteeProbe = (() => {
    const p1 = probe('audiotee', ['--help']);
    if (p1.ok) return p1;
    return probe('/opt/homebrew/bin/audiotee', ['--help']);
  })();
  checks.push(
    audioteeProbe.ok
      ? {
          id: 'audiotee',
          category: 'ear',
          status: 'ok',
          summary: `audiotee found (${audioteeProbe.path})`,
        }
      : {
          id: 'audiotee',
          category: 'ear',
          status: 'warn',
          summary: 'audiotee binary not found (needed for S4 system-audio Them track capture)',
          remediation: 'Install `audiotee` in PATH and grant Screen & System Audio Recording permission on macOS.',
        },
  );

  // 5. State directories & YAML configuration validation
  const missingDirs = [
    ...(existsSync(stateDir) ? [] : [stateDir]),
    ...REQUIRED_STATE_SUBDIRS.map((s) => join(stateDir, s)).filter((p) => !existsSync(p)),
  ];
  checks.push(
    missingDirs.length === 0
      ? {
          id: 'state_dirs',
          category: 'config',
          status: 'ok',
          summary: `State directory layout ready (${stateDir})`,
        }
      : {
          id: 'state_dirs',
          category: 'config',
          status: 'warn',
          summary: `Missing ${missingDirs.length} runtime directory(s) under ${stateDir}`,
          detail: missingDirs.join(', '),
          remediation: 'Run `npm run init` (or `npm run doctor -- --init`) to create runtime directories and seed example configs.',
        },
  );

  const reposPath = join(stateDir, 'repos.yaml');
  if (!existsSync(reposPath)) {
    checks.push({
      id: 'repos_yaml',
      category: 'config',
      status: 'warn',
      summary: `Missing ${reposPath}`,
      remediation: 'Run `npm run init` and map your real repositories in `~/.aiu-spy/repos.yaml`.',
    });
  } else {
    try {
      const raw = readFileSync(reposPath, 'utf8');
      const parsed = ReposConfigSchema.parse(parseYaml(raw) ?? {});
      const missingRepos = parsed.services
        .map((s) => ({ id: s.id, repo: expandHome(s.repo) }))
        .filter((s) => !existsSync(s.repo));
      if (parsed.services.length === 0 || missingRepos.length > 0) {
        checks.push({
          id: 'repos_yaml',
          category: 'config',
          status: 'warn',
          summary:
            parsed.services.length === 0
              ? `repos.yaml valid but has 0 configured services`
              : `repos.yaml valid (${parsed.services.length} services), ${missingRepos.length} repo path(s) do not exist locally (${missingRepos.map((m) => `${m.id}:${m.repo}`).join(', ')})`,
          remediation: 'Update `services[].repo` in `~/.aiu-spy/repos.yaml` to point to your real local Git checkouts.',
        });
      } else {
        checks.push({
          id: 'repos_yaml',
          category: 'config',
          status: 'ok',
          summary: `repos.yaml valid (${parsed.services.length} local service repo(s) verified)`,
        });
      }
    } catch (err) {
      checks.push({
        id: 'repos_yaml',
        category: 'config',
        status: 'fail',
        summary: `Invalid YAML/schema in ${reposPath}: ${err instanceof Error ? err.message : String(err)}`,
        remediation: 'Fix syntax/schema errors in `~/.aiu-spy/repos.yaml` (compare against `config/repos.example.yaml`).',
      });
    }
  }

  let configuredSkillsDir: string | undefined;
  const triggersPath = join(stateDir, 'triggers.yaml');
  if (!existsSync(triggersPath)) {
    checks.push({
      id: 'triggers_yaml',
      category: 'config',
      status: 'warn',
      summary: `Missing ${triggersPath}`,
      remediation: 'Run `npm run init` and fill in your real Feishu/SOC/Meego IDs in `~/.aiu-spy/triggers.yaml`.',
    });
  } else {
    try {
      const raw = readFileSync(triggersPath, 'utf8');
      const parsed = TriggersConfigSchema.parse(parseYaml(raw) ?? {});
      configuredSkillsDir = parsed.codex?.skills_dir;
      const placeholders: string[] = [];
      if (!parsed.feishu.self_user_id && !process.env.FEISHU_SELF_USER_ID && !process.env.FEISHU_USER_OPEN_ID) {
        placeholders.push('feishu.self_user_id');
      }
      if (parsed.feishu.boss.some((b) => b === 'ou_xxx')) {
        placeholders.push('feishu.boss(ou_xxx)');
      }
      if (parsed.soc.chats.some((c) => c === 'oc_alert_xxx')) {
        placeholders.push('soc.chats(oc_alert_xxx)');
      }
      if (!parsed.meego.user_key && !parsed.meego.requester_email) {
        placeholders.push('meego.user_key/requester_email');
      }
      checks.push(
        placeholders.length === 0
          ? {
              id: 'triggers_yaml',
              category: 'config',
              status: 'ok',
              summary: `triggers.yaml valid and personalized (${triggersPath})`,
            }
          : {
              id: 'triggers_yaml',
              category: 'config',
              status: 'warn',
              summary: `triggers.yaml schema valid, pending human identity fields: ${placeholders.join(', ')}`,
              remediation: 'Edit `~/.aiu-spy/triggers.yaml` to replace example placeholders with your real OpenID, SOC chat IDs, and Meego user key.',
            },
      );
    } catch (err) {
      checks.push({
        id: 'triggers_yaml',
        category: 'config',
        status: 'fail',
        summary: `Invalid YAML/schema in ${triggersPath}: ${err instanceof Error ? err.message : String(err)}`,
        remediation: 'Fix syntax/schema errors in `~/.aiu-spy/triggers.yaml` (compare against `config/triggers.example.yaml`).',
      });
    }
  }

  // 6. Matt Pocock skills resolution (including `grill-with-docs` -> `grilling` alias)
  const skillRoots = Array.from(
    new Set(
      [
        configuredSkillsDir,
        '~/.gemini/config/plugins/mattpocock-skills/skills',
        '~/.agents/skills',
        '~/.claude/skills',
        '~/.codex/skills',
      ]
        .filter((x): x is string => Boolean(x && x.trim()))
        .map((x) => expandHome(x)),
    ),
  );
  const missingSkills: string[] = [];
  for (const skill of EXPECTED_SKILLS) {
    const names = [skill, ...(SKILL_ALIASES[skill] ?? [])];
    const found = skillRoots.some((root) =>
      names.some((cand) => existsSync(join(root, cand, 'SKILL.md'))),
    );
    if (!found) missingSkills.push(skill);
  }
  checks.push(
    missingSkills.length === 0
      ? {
          id: 'skills',
          category: 'skills',
          status: 'ok',
          summary: `All ${EXPECTED_SKILLS.length} headless workflow skills resolved (including grill-with-docs alias)`,
        }
      : {
          id: 'skills',
          category: 'skills',
          status: 'warn',
          summary: `Missing ${missingSkills.length} optional skill file(s): ${missingSkills.join(', ')}`,
          remediation: 'Install `mattpocock-skills` or configure `codex.skills_dir` in `~/.aiu-spy/triggers.yaml`.',
        },
  );

  // 7. LaunchAgent plist & SpyMac.app bundle
  const launchdPlist = join(repoRoot, 'launchd', 'com.aiu-spy.engine.plist');
  checks.push(
    existsSync(launchdPlist)
      ? {
          id: 'launchd_plist',
          category: 'packaging',
          status: 'ok',
          summary: `LaunchAgent plist rendered (${launchdPlist})`,
        }
      : {
          id: 'launchd_plist',
          category: 'packaging',
          status: 'warn',
          summary: `LaunchAgent plist not yet rendered (${launchdPlist})`,
          remediation: 'Run `npm run launchd:render` to generate `launchd/com.aiu-spy.engine.plist`.',
        },
  );

  const spyMacApp = join(repoRoot, 'mac', 'dist', 'SpyMac.app', 'Contents', 'MacOS', 'SpyMac');
  checks.push(
    existsSync(spyMacApp)
      ? {
          id: 'spymac_app',
          category: 'packaging',
          status: 'ok',
          summary: `SpyMac.app bundle built (${join(repoRoot, 'mac', 'dist', 'SpyMac.app')})`,
        }
      : {
          id: 'spymac_app',
          category: 'packaging',
          status: 'warn',
          summary: 'SpyMac.app bundle not yet packaged under mac/dist/SpyMac.app',
          remediation: 'Run `./mac/build-app.sh` to package the macOS menu bar & HUD app.',
        },
  );

  const summary = {
    ok: checks.filter((c) => c.status === 'ok').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    fail: checks.filter((c) => c.status === 'fail').length,
  };

  return {
    ok: summary.fail === 0,
    stateDir,
    repoRoot,
    ...(initResult ? { initResult } : {}),
    checks,
    summary,
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [];
  lines.push(`AIU-SPY Doctor (stateDir=${report.stateDir})`);
  if (report.initResult) {
    const ir = report.initResult;
    lines.push(
      `[init] createdDirs=${ir.createdDirs.length} copiedFiles=${ir.copiedFiles.length} preservedFiles=${ir.preservedFiles.length}`,
    );
  }
  const iconOf: Record<DoctorStatus, string> = {
    ok: 'OK  ',
    warn: 'WARN',
    fail: 'FAIL',
  };
  for (const item of report.checks) {
    lines.push(`  [${iconOf[item.status]}] (${item.category}/${item.id}) ${item.summary}`);
    if (item.remediation && item.status !== 'ok') {
      lines.push(`         -> ${item.remediation}`);
    }
  }
  lines.push(
    `Summary: ${report.summary.ok} ok, ${report.summary.warn} warn, ${report.summary.fail} fail`,
  );
  return lines.join('\n');
}

const isDirect =
  Boolean(process.argv[1]) &&
  resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]!);

if (isDirect) {
  const argv = process.argv.slice(2);
  let doInit = false;
  let asJson = false;
  let strict = false;
  let stateDir: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--init') {
      doInit = true;
    } else if (arg === '--json') {
      asJson = true;
    } else if (arg === '--strict') {
      strict = true;
    } else if (arg === '--state-dir' && argv[i + 1]) {
      stateDir = argv[++i];
    }
  }

  const report = runDoctorSync({ stateDir, init: doInit });
  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatDoctorReport(report)}\n`);
  }
  const exitCode = !report.ok || (strict && report.summary.warn > 0) ? 1 : 0;
  process.exit(exitCode);
}
