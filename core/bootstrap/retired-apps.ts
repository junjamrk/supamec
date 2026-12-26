import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { DirectoryAppRuntime } from '../extensions/directory-app-runtime.ts'
import type { Store } from '../storage/store.ts'

const RECORD = /^([a-z][a-z0-9-]{0,39})\.json$/u
const record = z.object({ installation: z.string().uuid(), manifest: z.object({ name: z.string().trim().min(1) }) })

function readRecord(path: string) {
  try { return record.safeParse(JSON.parse(readFileSync(path, 'utf8'))).data } catch { return undefined }
}

/** Nothing says which language the owner reads, so the note is in both. */
function note(name: string, next: 'installed' | 'offered' | 'none', kept: string): string {
  const zh = {
    installed: '重做过的同名应用你已经装好了。',
    offered: '应用市场里有重做过的同名应用，可以在那里安装。',
    none: '应用市场里没有它的新版。还用得上的话告诉我，我请智能体照着重做一个。',
  }[next]
  const en = {
    installed: 'You already have the rebuilt app of the same name.',
    offered: 'The market has a rebuilt app of the same name that you can install.',
    none: 'The market has no new version of it. If you still need it, tell me and I will have an agent rebuild it.',
  }[next]
  return `「${name}」是旧版应用，SupaMec 不再运行它。${zh}它的记录没有删除：文件在 ${kept} ，其余的还在 SupaMec 的数据库里。\n\n`
    + `"${name}" is an app of the old kind, and SupaMec no longer runs it. ${en} Its records were not deleted: the files are in ${kept} and the rest is still in SupaMec's database.`
}

/**
 * Apps of the first kind were one JSON record in the folder that now holds app projects. They no longer run. Each is moved
 * out of the way together with its files, and the owner is told once, in the chief conversation. The record moves last and
 * the note has a fixed id, so an interrupted start finishes the job without saying it twice.
 */
export function retireOldApps({ store, runtime, nowMs, onError }: {
  readonly store: Store
  readonly runtime: DirectoryAppRuntime
  readonly nowMs: () => number
  readonly onError?: (error: unknown) => void
}): void {
  const { owner, tenantDir, installedRootDir } = runtime
  const journals = join(tenantDir, 'journals')
  const offered = new Set(runtime.registry.browse({ kind: 'app' }).map(found => found.entry.id))
  const move = (from: string, to: string) => { if (existsSync(from)) renameSync(from, to) }
  for (const entry of readdirSync(installedRootDir, { withFileTypes: true })) {
    const id = entry.isFile() && RECORD.exec(entry.name)?.[1]
    if (!id) continue
    try {
      const path = join(installedRootDir, entry.name)
      const app = readRecord(path)
      const kept = join(tenantDir, 'retired', id)
      mkdirSync(kept, { recursive: true, mode: 0o700 })
      store.harness.upsertDurableRequest({
        owner, scope: 'chief_ask', requestId: `app_retired:${app?.installation ?? id}`, status: 'completed', mainQuestion: '', nowMs: nowMs(),
        responseJson: JSON.stringify({
          answer: note(app?.manifest.name ?? id, runtime.getApp(id) ? 'installed' : offered.has(id) ? 'offered' : 'none', kept),
        }),
      })
      if (app) {
        move(join(journals, `${id}-${app.installation}.jsonl`), join(kept, 'records.jsonl'))
        move(join(tenantDir, 'workflows', app.installation), join(kept, 'workflow'))
      }
      renameSync(path, join(kept, 'app.json'))
    } catch (error) { onError?.(error) }
  }
}
