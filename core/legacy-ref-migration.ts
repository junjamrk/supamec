// The platform component is a decode alias. Persisted Ref strings can also be
// primary keys or inputs to hashed IDs, so retain their spelling in storage.
const legacyPlatform = 'aiu'
export const internalPlatform = 'mec'

export function canonicalPlatform(platform: string): string {
  return platform === legacyPlatform ? internalPlatform : platform
}

export function alternateInternalRef(value: string): string {
  const current = `ref:${internalPlatform}/`
  const legacy = `ref:${legacyPlatform}/`
  if (value.startsWith(current)) return legacy + value.slice(current.length)
  if (value.startsWith(legacy)) return current + value.slice(legacy.length)
  return value
}
