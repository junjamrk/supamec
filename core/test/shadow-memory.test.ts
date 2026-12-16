import assert from 'node:assert/strict'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  buildIsolatedCodexConfigToml,
  buildSanitizedClaudeSpawnSpec,
  buildSanitizedCodexSpawnSpec,
  buildSanitizedEnv,
  CODEX_DISABLE_SHADOW_MEMORY_FLAGS,
  materializeIsolatedCodexHome,
  purgeShadowMemoryFiles,
} from '../runtime/shadow-memory.ts'
import {
  DEFAULT_VAULT_KEYCHAIN_SERVICE,
  InMemoryTestVault,
  MacKeychainVault,
  maskSecretValue,
  migrateLegacySecretsFile,
  type KeychainCommandRunner,
} from '../security/vault.ts'

describe('Shadow Memory Isolation (R2.8)', () => {
  it('materializes non-symlink 0600 config.toml with memories disabled and unlinks legacy config symlink without touching source', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'shadow-mem-iso-'))
    try {
      const sourceHome = join(tmp, 'user-codex')
      const stateDir = join(tmp, 'supamec')
      const isolatedHome = join(stateDir, 'codex-home')
      mkdirSync(sourceHome, { recursive: true })
      mkdirSync(isolatedHome, { recursive: true })

      const sourceAuth = '{"token":"user-auth"}\n'
      const sourceConfig = 'model = "gpt-5"\n\n[features]\nmemories = true\n\n[memories]\ngenerate_memories = true\nuse_memories = true\n'
      writeFileSync(join(sourceHome, 'auth.json'), sourceAuth, 'utf8')
      writeFileSync(join(sourceHome, 'config.toml'), sourceConfig, 'utf8')

      // Simulate old broken symlinked config.toml and legacy auth.json symlink
      symlinkSync(join(sourceHome, 'config.toml'), join(isolatedHome, 'config.toml'))
      symlinkSync(join(sourceHome, 'auth.json'), join(isolatedHome, 'auth.json'))
      assert.equal(lstatSync(join(isolatedHome, 'config.toml')).isSymbolicLink(), true)
      assert.equal(lstatSync(join(isolatedHome, 'auth.json')).isSymbolicLink(), true)

      const result = materializeIsolatedCodexHome({
        stateDir,
        sourceCodexHomeDir: sourceHome,
      })

      assert.deepEqual(result.linkedFiles, [])
      assert.equal(existsSync(join(isolatedHome, 'auth.json')), false)
      assert.equal(result.configIsSymlink, false)
      assert.equal(result.configMode, 0o600)

      const cfgStat = lstatSync(join(isolatedHome, 'config.toml'))
      assert.equal(cfgStat.isSymbolicLink(), false)
      assert.equal(cfgStat.isFile(), true)
      assert.equal(cfgStat.mode & 0o777, 0o600)

      const isolatedCfg = readFileSync(join(isolatedHome, 'config.toml'), 'utf8')
      assert.match(isolatedCfg, /^\[features\]$/m)
      assert.match(isolatedCfg, /^memories = false$/m)
      assert.match(isolatedCfg, /^\[memories\]$/m)
      assert.match(isolatedCfg, /^generate_memories = false$/m)
      assert.match(isolatedCfg, /^use_memories = false$/m)

      // Source ~/.codex/config.toml and ~/.codex/auth.json must never be modified.
      assert.equal(readFileSync(join(sourceHome, 'config.toml'), 'utf8'), sourceConfig)
      assert.equal(readFileSync(join(sourceHome, 'auth.json'), 'utf8'), sourceAuth)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('preserves existing isolated non-memory config settings while forcing shadow memory off', () => {
    const existing = [
      'model = "Aiden/pro-gpt-6-astra"',
      'model_provider = "local_gateway"',
      '',
      '[features]',
      'image_generation = true',
      'memories = true',
      '',
      '[model_providers.local_gateway]',
      'name = "SupaMec"',
      '',
    ].join('\n')

    const next = buildIsolatedCodexConfigToml(existing)
    assert.match(next, /model = "Aiden\/pro-gpt-6-astra"/)
    assert.match(next, /image_generation = true/)
    assert.match(next, /\[model_providers\.local_gateway\]/)
    assert.match(next, /^memories = false$/m)
    assert.doesNotMatch(next, /^memories = true$/m)
    assert.match(next, /^\[memories\]$/m)
    assert.match(next, /^generate_memories = false$/m)
    assert.match(next, /^use_memories = false$/m)
  })

  it('purges or quarantines stale memories*.sqlite* and memories_v2* while keeping state_5.sqlite and sessions', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'shadow-mem-purge-'))
    try {
      const codexHome = join(tmp, 'codex-home')
      const quarantineDir = join(tmp, 'quarantine')
      mkdirSync(join(codexHome, 'sessions'), { recursive: true })
      mkdirSync(join(codexHome, 'memories_v2', 'nested'), { recursive: true })

      writeFileSync(join(codexHome, 'memories_1.sqlite'), 'sqlite-1', 'utf8')
      writeFileSync(join(codexHome, 'memories_1.sqlite-shm'), 'shm-1', 'utf8')
      writeFileSync(join(codexHome, 'memories_1.sqlite-wal'), 'wal-1', 'utf8')
      writeFileSync(join(codexHome, 'memories_v2_1.sqlite'), 'sqlite-v2', 'utf8')
      writeFileSync(join(codexHome, 'memories_v2_1.sqlite-wal'), 'wal-v2', 'utf8')
      writeFileSync(join(codexHome, 'memories_v2', 'nested', 'db.sqlite'), 'nested', 'utf8')
      writeFileSync(join(codexHome, 'state_5.sqlite'), 'keep-state', 'utf8')
      writeFileSync(join(codexHome, 'sessions', 'keep.jsonl'), 'keep-session', 'utf8')

      const dry = purgeShadowMemoryFiles(codexHome, { mode: 'quarantine', quarantineDir, dryRun: true })
      assert.equal(dry.matchedPaths.length, 6)
      assert.equal(dry.quarantinedPaths.length, 0)
      assert.equal(existsSync(join(codexHome, 'memories_1.sqlite')), true)

      const quarantined = purgeShadowMemoryFiles(codexHome, { mode: 'quarantine', quarantineDir })
      assert.equal(quarantined.errors.length, 0)
      assert.equal(quarantined.quarantinedPaths.length, 6)
      assert.equal(existsSync(join(codexHome, 'memories_1.sqlite')), false)
      assert.equal(existsSync(join(codexHome, 'memories_1.sqlite-wal')), false)
      assert.equal(existsSync(join(codexHome, 'memories_v2')), false)
      assert.equal(existsSync(join(codexHome, 'memories_v2_1.sqlite')), false)
      assert.equal(existsSync(join(codexHome, 'state_5.sqlite')), true)
      assert.equal(existsSync(join(codexHome, 'sessions', 'keep.jsonl')), true)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('builds sanitized Codex and Claude spawn flags and environment variables', () => {
    const codexSpec = buildSanitizedCodexSpawnSpec({
      codexHomeDir: '/tmp/isolated-codex-home',
      extraArgs: ['exec', 'check status'],
      baseEnv: { PATH: '/usr/bin', CODEX_HOME: '/Users/someone/.codex' },
    })
    assert.equal(codexSpec.env.CODEX_HOME, '/tmp/isolated-codex-home')
    assert.deepEqual(codexSpec.args, [
      ...CODEX_DISABLE_SHADOW_MEMORY_FLAGS,
      'exec',
      'check status',
    ])

    const claudeSpec = buildSanitizedClaudeSpawnSpec({
      extraArgs: ['-p', 'hello'],
      baseEnv: { PATH: '/usr/bin' },
    })
    assert.equal(claudeSpec.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1')
    assert.deepEqual(claudeSpec.args, ['--settings', '{"autoMemoryEnabled":false}', '-p', 'hello'])
  })

  it('enforces strict ENV_ALLOWLIST and git isolation defaults in buildSanitizedEnv', () => {
    const clean = buildSanitizedEnv({
      PATH: '/usr/bin',
      HOME: '/tmp/session-home',
      SUPAMEC_CORE_TOKEN: 'leaked_core',
      OPENAI_API_KEY: 'leaked_openai',
      ANTHROPIC_API_KEY: 'leaked_anthropic',
      SSH_AUTH_SOCK: '/tmp/ssh.sock',
      FEISHU_APP_SECRET: 'leaked_feishu',
      EXTRA_HOST_VAR: 'should_not_pass',
    })
    assert.equal(clean.PATH, '/usr/bin')
    assert.equal(clean.HOME, '/tmp/session-home')
    assert.equal(clean.GIT_CONFIG_GLOBAL, '/dev/null')
    assert.equal(clean.GIT_CONFIG_NOSYSTEM, '1')
    assert.equal(clean.SUPAMEC_CORE_TOKEN, undefined)
    assert.equal(clean.OPENAI_API_KEY, undefined)
    assert.equal(clean.ANTHROPIC_API_KEY, undefined)
    assert.equal(clean.SSH_AUTH_SOCK, undefined)
    assert.equal(clean.FEISHU_APP_SECRET, undefined)
    assert.equal(clean.EXTRA_HOST_VAR, undefined)
  })
})

describe('Core Security Vault (R4 Phase A)', () => {
  it('stores, masks, migrates, and securely wipes legacy plaintext .vault-secrets.json', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'core-vault-test-'))
    try {
      const legacyFile = join(tmp, '.vault-secrets.json')
      writeFileSync(
        legacyFile,
        JSON.stringify({ vk_alpha: 'secret_alpha_9999', vk_beta: 'secret_beta_1234' }),
        { encoding: 'utf8', mode: 0o600 },
      )

      const vault = new InMemoryTestVault()
      const migration = migrateLegacySecretsFile(legacyFile, vault)
      assert.equal(migration.migratedCount, 2)
      assert.equal(migration.deleted, true)
      assert.equal(existsSync(legacyFile), false)
      assert.equal(vault.getSecret('vk_alpha'), 'secret_alpha_9999')
      assert.equal(vault.getSecret('vk_beta'), 'secret_beta_1234')
      assert.equal(maskSecretValue('secret_alpha_9999', 'token'), 'token_••••••••••9999')
      assert.equal(vault.deleteSecret('vk_alpha'), true)
      assert.equal(vault.getSecret('vk_alpha'), null)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('invokes macOS security CLI via stdin hex (-i / -X) without exposing raw secrets in argv', () => {
    const calls: Array<{ args: readonly string[]; input?: string }> = []
    const store = new Map<string, string>()

    const mockRunner: KeychainCommandRunner = {
      run(args, input) {
        calls.push({ args, input })
        if (args[0] === '-i' && input) {
          const match = /add-generic-password -U -a "([^"]+)" -s "([^"]+)" -X ([0-9a-f]+)/i.exec(input)
          if (!match) return { status: 1, stdout: '', stderr: 'bad script' }
          const key = `${match[2]}:${match[1]}`
          store.set(key, Buffer.from(match[3]!, 'hex').toString('utf8'))
          return { status: 0, stdout: '', stderr: '' }
        }
        if (args[0] === 'find-generic-password') {
          const acct = args[args.indexOf('-a') + 1]
          const svc = args[args.indexOf('-s') + 1]
          const val = store.get(`${svc}:${acct}`)
          if (val === undefined) return { status: 44, stdout: '', stderr: 'not found' }
          return { status: 0, stdout: `${val}\n`, stderr: '' }
        }
        if (args[0] === 'delete-generic-password') {
          const acct = args[args.indexOf('-a') + 1]
          const svc = args[args.indexOf('-s') + 1]
          const deleted = store.delete(`${svc}:${acct}`)
          return { status: deleted ? 0 : 44, stdout: '', stderr: '' }
        }
        return { status: 1, stdout: '', stderr: 'unsupported' }
      },
    }

    const keychain = new MacKeychainVault({ runner: mockRunner })
    const secret = 'tok_super_secret_value_8888'
    keychain.setSecret('vk_1', secret)

    assert.equal(calls[0]?.args.includes(secret), false)
    assert.equal(calls[0]?.input?.includes(secret), false)
    assert.equal(calls[0]?.input?.includes(DEFAULT_VAULT_KEYCHAIN_SERVICE), true)
    assert.equal(keychain.getSecret('vk_1'), secret)
    assert.equal(keychain.hasSecret('vk_1'), true)
    assert.equal(keychain.deleteSecret('vk_1'), true)
    assert.equal(keychain.getSecret('vk_1'), null)
  })
})
