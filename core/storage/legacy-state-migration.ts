import { immutableSet } from '../sdk/collections.ts'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'

import type { MecPaths } from './paths.ts'

export const LEGACY_STATE_DIR_NAME = '.aiu-spy'
export const LEGACY_AGENT_DIR_NAME = '.superagent'

export interface LegacyV2MigrationResult {
  migrated: boolean
  markerPath: string
  legacyDir: string
  copiedFiles: string[]
  skippedExisting: string[]
}

const SENSITIVE_LEGACY_FILES = immutableSet([
  'api-token',
  'config.json',
  'mcp.json',
  'providers.json',
  'super-agent.sqlite',
  'super-agent.sqlite-wal',
  'super-agent.sqlite-shm',
  'vault.enc.json',
  'vault.json',
])

const TOP_LEVEL_LEGACY_FILES = [
  'config.json',
  'mcp.json',
  'vault.enc.json',
  'providers.json',
  'vault.json',
  'api-token',
] as const

const LEGACY_SUBDIRS = [
  'agents',
  'brains',
  'skills',
  'plugins',
  'files',
  'logs',
  'certs',
  'bin',
  'vm',
  'state',
] as const

function copyFileAtomic(src: string, dest: string, mode?: number): void {
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
  const tmp = `${dest}.tmp.${process.pid}.${Date.now()}`
  copyFileSync(src, tmp)
  if (mode !== undefined) {
    try {
      chmodSync(tmp, mode)
    } catch { /* ignore on filesystems that disallow chmod */ }
  }
  renameSync(tmp, dest)
}

function copyMissingTree(
  srcDir: string,
  destDir: string,
  rootLegacyDir: string,
  copiedFiles: string[],
  skippedExisting: string[],
): void {
  if (!existsSync(srcDir)) return
  mkdirSync(destDir, { recursive: true, mode: 0o700 })
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = join(srcDir, entry.name)
    const destPath = join(destDir, entry.name)
    if (entry.isDirectory()) {
      copyMissingTree(srcPath, destPath, rootLegacyDir, copiedFiles, skippedExisting)
    } else if (entry.isFile()) {
      const rel = relative(rootLegacyDir, srcPath)
      if (existsSync(destPath)) {
        skippedExisting.push(rel)
      } else {
        copyFileAtomic(srcPath, destPath)
        copiedFiles.push(rel)
      }
    }
  }
}

/**
 * Losslessly migrates legacy `~/.aiu-spy/` and `~/.aiu-spy/v2/` into canonical `~/.mec/`
 * without deleting legacy directories or overwriting newer files at the canonical destination.
 */
export function migrateLegacyStateDir(
  paths: MecPaths,
  homeDir: string = homedir(),
): LegacyV2MigrationResult {
  const candidateLegacyDirs = [
    resolve(homeDir, LEGACY_STATE_DIR_NAME),
    resolve(homeDir, LEGACY_STATE_DIR_NAME, 'v2'),
  ]
  const markerPath = join(paths.rootDir, '.migrated-from-legacy')
  const copiedFiles: string[] = []
  const skippedExisting: string[] = []
  const activeLegacyDirs = candidateLegacyDirs.filter(
    (dir) => dir !== paths.rootDir && existsSync(dir),
  )

  if (activeLegacyDirs.length === 0 || existsSync(markerPath)) {
    return {
      migrated: false,
      markerPath,
      legacyDir: activeLegacyDirs[0] ?? candidateLegacyDirs[0]!,
      copiedFiles,
      skippedExisting,
    }
  }

  mkdirSync(paths.rootDir, { recursive: true, mode: 0o700 })

  for (const legacyDir of activeLegacyDirs) {
    const legacyDb = join(legacyDir, 'super-agent.sqlite')
    if (existsSync(legacyDb)) {
      if (existsSync(paths.dbPath)) {
        if (!copiedFiles.includes('super-agent.sqlite') && !skippedExisting.includes('super-agent.sqlite')) {
          skippedExisting.push('super-agent.sqlite')
        }
      } else {
        for (const suffix of ['-wal', '-shm'] as const) {
          const sidecarSrc = `${legacyDb}${suffix}`
          const sidecarDest = `${paths.dbPath}${suffix}`
          if (existsSync(sidecarSrc) && !existsSync(sidecarDest)) {
            copyFileAtomic(sidecarSrc, sidecarDest, 0o600)
            copiedFiles.push(`super-agent.sqlite${suffix}`)
          }
        }
        copyFileAtomic(legacyDb, paths.dbPath, 0o600)
        copiedFiles.push('super-agent.sqlite')
      }
    }

    for (const fileName of TOP_LEVEL_LEGACY_FILES) {
      const src = join(legacyDir, fileName)
      if (!existsSync(src)) continue
      const dest = join(paths.rootDir, fileName)
      if (existsSync(dest)) {
        if (!copiedFiles.includes(fileName) && !skippedExisting.includes(fileName)) {
          skippedExisting.push(fileName)
        }
        continue
      }
      copyFileAtomic(src, dest, SENSITIVE_LEGACY_FILES.has(fileName) ? 0o600 : undefined)
      copiedFiles.push(fileName)
    }

    for (const sub of LEGACY_SUBDIRS) {
      copyMissingTree(join(legacyDir, sub), join(paths.rootDir, sub), legacyDir, copiedFiles, skippedExisting)
    }
  }

  const primaryLegacyDir = activeLegacyDirs[0]!
  const markerTmp = `${markerPath}.tmp.${process.pid}.${Date.now()}`
  writeFileSync(
    markerTmp,
    JSON.stringify({ migratedAt: new Date().toISOString(), from: activeLegacyDirs, copiedFiles }, null, 2) + '\n',
    { mode: 0o600 },
  )
  renameSync(markerTmp, markerPath)

  return {
    migrated: true,
    markerPath,
    legacyDir: primaryLegacyDir,
    copiedFiles,
    skippedExisting,
  }
}
