import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  exportAppBundle,
  generateAppKeys,
  loadAndVerifyAppBundle,
  packApp,
  publishApp,
  rollbackApp,
  syncApp,
  verifyAppRelease,
} from '../core/extensions/app-distribution.ts'
import { validateAppDirectory } from '../core/extensions/directory-app-manifest.ts'
import { describePermissions } from '../core/extensions/app-plain-permissions.ts'
import { lintAppForPublish, summarizeManifestPermissions } from '../core/extensions/app-publish-linter.ts'
import { verifySignedRegistryIndex, writeSignedRegistryFile } from '../core/extensions/app-registry.ts'
import { checkAdapter, checkAppSandbox } from '../core/extensions/app-sandbox.ts'

const commands = {
  keygen: ['<prefix>', generateAppKeys],
  pack: ['<manifest.json> <prefix.key> <release.json>', packApp],
  publish: ['<manifest.json> <prefix.key> <local-repository>', publishApp],
  verify: ['<release.json|https://...> <prefix.pub>', verifyAppRelease],
  sync: ['<state-dir> <release.json|https://...> <prefix.pub> [app-id]', syncApp],
  rollback: ['<state-dir> <app-id> <version> <prefix.pub>', rollbackApp],
  'sandbox-check': ['', checkAppSandbox],
  'pack-adapter': ['<adapter.mjs> <prefix.key> <release.json>', (...args) => packApp(...args, 'mcp-check')],
  'check-adapter': ['<release.json> <prefix.pub> <approved-sha256>', checkAdapter],
  // Plan-to-Nine v2 directory app (.supamecpkg) & signed registry.json commands
  lint: ['<app-dir>', (appDir) => lintAppForPublish(appDir)],
  'export-pkg': ['<app-dir> <prefix.key> <out.supamecpkg>', (appDir, keyPath, outputPath) => {
    const res = exportAppBundle({ appDir, privateKeyPemOrPath: keyPath, outputPath })
    return {
      protocol: res.protocol,
      id: res.id,
      version: res.version,
      snapshotSha256: res.snapshotSha256,
      publisherKeyId: res.publisherKeyId,
      outputPath: res.outputPath,
      byteSize: res.byteSize,
      auditPassed: res.audit.passed,
    }
  }],
  'verify-pkg': ['<bundle.supamecpkg|https://...> [prefix.pub]', async (source, pubPath) => {
    const res = await loadAndVerifyAppBundle(source, pubPath, { allowLocalFile: true, allowKeyFilePath: true })
    return {
      protocol: res.bundle.protocol,
      id: res.manifest.id,
      version: res.manifest.version,
      snapshotSha256: res.snapshotSha256,
      publisherKeyId: res.publisherKeyId,
      trustedByPinnedKey: res.trustedByPinnedKey,
      permissions: res.permissionsSummary,
      totalBytes: res.totalBytes,
    }
  }],
  'sign-registry': ['<unsigned-registry.json> <prefix.key> <registry.json>', (src, keyPath, outPath) => {
    const unsigned = JSON.parse(readFileSync(src, 'utf8'))
    const signed = writeSignedRegistryFile(unsigned, keyPath, outPath)
    return {
      protocol: signed.protocol,
      registryId: signed.registryId,
      publisherKeyId: signed.publisherKeyId,
      entries: signed.entries.length,
      outputPath: outPath,
    }
  }],
  // Rewrites the catalog from the app folders it lists, then signs it. Without a key it makes one and throws it away.
  'refresh-registry': ['<registry.json> <prefix.pub> [prefix.key]', (path, pubPath, keyPath) => {
    const { publisherKeyId: _key, signature: _signature, ...unsigned } = JSON.parse(readFileSync(path, 'utf8'))
    const pair = keyPath
      ? { privateKey: createPrivateKey(readFileSync(keyPath)), publicKey: createPublicKey(readFileSync(keyPath)) }
      : generateKeyPairSync('ed25519')
    const entries = unsigned.entries.map(entry => {
      if (!entry.bundledDir) return entry
      const { manifest, snapshotSha256 } = validateAppDirectory(join(import.meta.dirname, '..', entry.bundledDir))
      const { name, version, author, description } = manifest
      return {
        ...entry, name, version, author, description, snapshotSha256,
        tabsCount: manifest.tabs.length, permissionsSummary: [...summarizeManifestPermissions(manifest)],
        permissionsPlain: describePermissions(manifest.permissions, manifest),
      }
    })
    const signed = writeSignedRegistryFile(
      { ...unsigned, updatedAtIso: new Date().toISOString(), entries },
      pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), path,
    )
    writeFileSync(pubPath, pair.publicKey.export({ type: 'spki', format: 'pem' }))
    return { registryId: signed.registryId, publisherKeyId: signed.publisherKeyId, entries: signed.entries.length }
  }],
  'verify-registry': ['<registry.json> <prefix.pub>', (src, pubPath) => {
    const raw = JSON.parse(readFileSync(src, 'utf8'))
    const verified = verifySignedRegistryIndex(raw, pubPath)
    return {
      protocol: verified.protocol,
      registryId: verified.registryId,
      publisherKeyId: verified.publisherKeyId,
      entries: verified.entries.length,
    }
  }],
}

const [verb, ...args] = process.argv.slice(2)
const entry = Object.hasOwn(commands, verb) && commands[verb]
const tokens = entry ? entry[0].split(' ').filter(Boolean) : []
const requiredCount = tokens.filter((t) => !t.startsWith('[')).length
const maxCount = tokens.length
if (!entry || args.length < requiredCount || args.length > maxCount || args.some((a) => !a.trim())) {
  console.log('node scripts/app-distribution.mjs <command>\n' +
    Object.entries(commands).map(([name, [usage]]) => '  ' + name + ' ' + usage).join('\n') +
    '\nHTTPS sync requires app-id. Only an owner can approve staged apps in the market.')
  if (verb && verb !== '--help') process.exitCode = 1
} else {
  try {
    console.log(JSON.stringify(await entry[1](...args)))
  } catch (error) {
    const detail = ['ZodError', 'SyntaxError'].includes(error.name) ? 'Invalid release format' : error.message
    console.error(JSON.stringify({ error: detail }))
    process.exitCode = 1
  }
}
