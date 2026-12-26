// Adapted from Orca d337d7a2, src/main/acp/launch/acp-launch-registry.ts,
// src/main/*/*-acp-launch-spec.ts and src/shared/agent-launch/catalog/acp-chat-command-display.ts,
// with detection aliases from src/shared/agent-launch/catalog/tui-agent-config.ts (c74814d9).
// MIT, Copyright (c) 2026 Lovecast Inc. See third_party/orca/LICENSE.
// Local ACP arguments only. Installation and login commands are for display.
interface Launch {
  args: readonly string[]
  env?: Readonly<Record<string, string>>
}

interface AdapterLaunch extends Launch {
  kind: 'adapter'
  command: string
  executableEnv: 'CLAUDE_CODE_EXECUTABLE' | 'CODEX_PATH' | 'PI_ACP_PI_COMMAND'
  install: string
}

type ReaderFlags = { args: readonly string[]; modelFlag: string } & (
  | { kind: 'pi' }
  | { kind: 'claude' | 'codex'; schemaFlag: string }
)
export type ProgramReader = ReaderFlags & {
  command: string
  searchPath: string
  /** Underlying CLI binary path when `command` is an in-repo Node bridge (e.g. ACP reader). */
  targetCommand?: string
}

export type LoginStatusParser = 'claude-json' | 'exit-code' | 'pi-models' | 'agy-status' | 'opencode-auth'

export interface LoginStatusCheck {
  readonly args: readonly string[]
  readonly parse: LoginStatusParser
}

interface Program {
  id: string
  label: string
  detect: readonly [string, ...string[]]
  homepage: string
  versionArgs: readonly string[]
}

export type ProgramEntry = Program & (
  | {
      acp: Launch & { kind: 'native' }
      loginStatus?: LoginStatusCheck
      loginCommand?: string
      /** Native ACP binary supports read-only structured reading via the bundled ACP reader bridge. */
      acpReader?: true
    }
  | {
      acp: AdapterLaunch
      oneShot: ReaderFlags
      loginStatus: LoginStatusCheck
      loginCommand: string
      minimum?: { version: string, upgrade: string }
    }
)

const versionArgs = ['--version']
const openCodeEnv = { OPENCODE_CLIENT: 'acp', OPENCODE_ENABLE_QUESTION_TOOL: 'false' }

function native(
  id: string,
  label: string,
  detect: Program['detect'],
  homepage: string,
  args: readonly string[],
  env?: Launch['env'],
  extra?: { loginStatus?: LoginStatusCheck; loginCommand?: string; acpReader?: true },
): ProgramEntry {
  return { id, label, detect, homepage, versionArgs, acp: { kind: 'native', args, env }, ...extra }
}

// 只做问答。版本探测、单次阅读和 ACP 子进程都不加载工作区内的扩展和工具。
export const piReadOnly = ['--offline', '--no-approve', '--no-session', '--no-tools', '--no-extensions', '--no-mcp',
  '--no-context-files', '--no-skills', '--no-prompt-templates', '--no-themes'] as const

export const programTable: readonly ProgramEntry[] = [
  {
    id: 'claude-code', label: 'Claude Code', detect: ['claude'], homepage: 'https://code.claude.com/docs/en/setup',
    versionArgs, minimum: { version: '2.1.327', upgrade: 'claude update' },
    acp: {
      kind: 'adapter', command: 'claude-agent-acp', args: [], executableEnv: 'CLAUDE_CODE_EXECUTABLE',
      install: 'npm install -g @agentclientprotocol/claude-agent-acp', env: { DISABLE_AUTOUPDATER: '1' },
    },
    loginStatus: { args: ['auth', 'status'], parse: 'claude-json' }, loginCommand: 'claude auth login',
    oneShot: {
      kind: 'claude', schemaFlag: '--json-schema', modelFlag: '--model',
      args: ['-p', '--tools', '', '--disable-slash-commands', '--strict-mcp-config',
        '--output-format', 'json', '--no-session-persistence'],
    },
  },
  {
    id: 'codex', label: 'Codex', detect: ['codex'], homepage: 'https://developers.openai.com/codex/cli/',
    versionArgs,
    acp: {
      kind: 'adapter', command: 'codex-acp', args: [], executableEnv: 'CODEX_PATH',
      install: 'npm install -g @agentclientprotocol/codex-acp',
      // Q91：可写模式的第一次 thread/start 会把工作目录记成受信任项目，写进本人的 config.toml。
      // 第一次请求就用只读，产品原本也只停在只读；本人授权过的模式仍由 set_mode 切过去。
      env: { NO_BROWSER: 'true', INITIAL_AGENT_MODE: 'read-only' },
    },
    loginStatus: { args: ['login', 'status'], parse: 'exit-code' }, loginCommand: 'codex login',
    oneShot: {
      kind: 'codex', schemaFlag: '--output-schema', modelFlag: '-m',
      args: ['exec', '--json', '--ephemeral', '--sandbox', 'read-only', '--skip-git-repo-check',
        '--ignore-user-config', '--ignore-rules'],
    },
  },
  {
    id: 'pi', label: 'Pi', detect: ['pi'], homepage: 'https://pi.dev/',
    versionArgs, minimum: { version: '1.11.0', upgrade: 'npm install @earendil-works/pi-coding-agent@1.11.0' },
    acp: {
      kind: 'adapter', command: 'pi-acp', args: [], executableEnv: 'PI_ACP_PI_COMMAND',
      install: 'npm install pi-acp@0.0.36', env: { PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1' },
    },
    loginStatus: { args: [...piReadOnly, '--list-models'], parse: 'pi-models' },
    loginCommand: 'pi', oneShot: { kind: 'pi', modelFlag: '--model', args: [...piReadOnly, '--print', '--mode', 'json'] },
  },
  native('grok', 'Grok', ['grok'], 'https://x.ai/', ['agent', 'stdio']),
  native('opencode', 'OpenCode', ['opencode'], 'https://opencode.ai/docs/', ['acp'], openCodeEnv, {
    loginStatus: { args: ['auth', 'list'], parse: 'opencode-auth' },
    loginCommand: 'opencode auth login',
    acpReader: true,
  }),
  native('opencode2', 'OpenCode 2', ['opencode2'], 'https://opencode.ai/docs/', ['acp'], openCodeEnv, {
    loginStatus: { args: ['auth', 'list'], parse: 'opencode-auth' },
    loginCommand: 'opencode2 auth login',
    acpReader: true,
  }),
  native('omp', 'oh-my-pi', ['omp'], 'https://github.com/can1357/oh-my-pi', ['acp'], { PI_NO_PTY: '1' }),
  native('antigravity', 'Antigravity', ['agy'], 'https://antigravity.google/', ['acp'], { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }, {
    loginStatus: { args: ['login', '--status'], parse: 'agy-status' },
    loginCommand: 'agy login',
    acpReader: true,
  }),
  native('copilot', 'GitHub Copilot', ['copilot'], 'https://github.com/features/copilot/cli/', ['--acp']),
  native('kimi', 'Kimi Code', ['kimi', 'kimi-code'], 'https://github.com/MoonshotAI/kimi-cli', ['acp'], { KIMI_CODE_NO_AUTO_UPDATE: '1' }),
  native('cursor', 'Cursor', ['cursor-agent'], 'https://cursor.com/cli', ['--disable-auto-update', 'acp']),
  native('hermes', 'Hermes Agent', ['hermes'], 'https://hermes-agent.nousresearch.com/', ['acp']),
  native('kiro', 'Kiro', ['kiro-cli'], 'https://kiro.dev/cli/', ['acp', '--agent-engine', 'v3', '--auth-method', 'cli']),
  native('goose', 'Goose', ['goose'], 'https://goose-docs.ai/', ['acp']),
  native('aug', 'Auggie', ['auggie'], 'https://www.augmentcode.com/', ['--acp']),
  native('kilo', 'Kilo', ['kilo'], 'https://kilo.ai/', ['acp'], { KILO_ENABLE_QUESTION_TOOL: 'false' }),
  native('mimo-code', 'MiMo Code', ['mimo'], 'https://mimo.xiaomi.com/', ['acp'], { MIMOCODE_ENABLE_QUESTION_TOOL: 'false' }),
  native('gemini', 'Gemini CLI', ['gemini'], 'https://geminicli.com/', ['--acp', '--approval-mode', 'default'], { NO_BROWSER: 'true' }),
  native('droid', 'Droid', ['droid'], 'https://docs.factory.ai/', ['exec', '--output-format', 'acp'],
    { DROID_DISABLE_AUTO_UPDATE: 'true', FACTORY_DROID_AUTO_UPDATE_ENABLED: 'false' }),
  native('qwen-code', 'Qwen Code', ['qwen'], 'https://github.com/QwenLM/qwen-code', ['--acp']),
  native('cline', 'Cline', ['cline'], 'https://cline.bot/', ['--acp'], { CLINE_SESSION_BACKEND_MODE: 'local' }),
  native('devin', 'Devin', ['devin'], 'https://devin.ai/', ['acp', '--process-model', 'in-process']),
  native('codebuddy', 'CodeBuddy', ['codebuddy', 'cbc'], 'https://www.codebuddy.ai/', ['--acp']),
  native('dsh', 'DeepSeek Harness', ['dsh'], 'https://github.com/deepseek-ai/deepseek-harness', ['--profile', 'acp']),
  native('qoder-cn', 'Qoder CN', ['qoderclicn', 'qodercn'], 'https://qoder.cn/', ['--acp']),
]
