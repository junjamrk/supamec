import { constants, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { providersStoreSchema, type ProvidersStoreSnapshot } from './types.ts'

export function loadProvidersStore(stateDir: string): ProvidersStoreSnapshot | null {
  const path = join(stateDir, 'providers.json')
  try {
    const file = lstatSync(path)
    if (!file.isFile() || file.nlink !== 1) return null
    const parsed = providersStoreSchema.safeParse(JSON.parse(readFileSync(path, {
      encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW,
    })))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}
