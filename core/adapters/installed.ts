import { allInstalledSources } from './sources-bundle.ts'
import type { SourceRegistration } from './personal-source.ts'

/** Only providers compiled into the host may be selected in a personal configuration. */
export const installedSources: readonly SourceRegistration[] = allInstalledSources()
