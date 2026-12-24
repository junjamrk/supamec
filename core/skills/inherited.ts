import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { readSkillFile } from './files.ts'
import { isInsideDirectory, readSkillSummary } from './parse.ts'
import { globalSkillRoots } from './providers.ts'

/** A skill that belongs to one of the owner's agents. That agent loads it by itself; the product only shows it. */
export interface InheritedSkill {
  name: string
  description: string
  path: string
  /** The name of the agent whose folder it is in. */
  program: string
  /** The plugin that brought it. */
  plugin?: string
}

const LABELS: Record<string, string> = {
  claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity', gemini: 'Gemini CLI', cursor: 'Cursor', pi: 'Pi', copilot: 'GitHub Copilot',
  opencode: 'OpenCode', 'qwen-code': 'Qwen Code', continue: 'Continue', trae: 'Trae', grok: 'Grok', kiro: 'Kiro', codebuddy: 'CodeBuddy',
}

const attempt = <T>(read: () => T, otherwise: T): T => { try { return read() } catch { return otherwise } }
const json = <T>(path: string, shape: z.ZodType<T>): T | undefined => attempt(() => shape.parse(JSON.parse(readFileSync(path, 'utf8'))), undefined)
/** Subfolders by name, including linked ones, which is how skill installers place them. */
const folders = (dir: string) => attempt(() => readdirSync(dir).filter(name => attempt(() => statSync(join(dir, name)).isDirectory(), false)), [])

interface Plugin { id: string, dir: string }

const installedSchema = z.object({ plugins: z.record(z.array(z.object({ scope: z.string(), installPath: z.string() }))) })
const enabledSchema = z.object({ enabledPlugins: z.record(z.unknown()) })

function claudePlugins(home: string): Plugin[] {
  const enabled = json(join(home, '.claude', 'settings.json'), enabledSchema)?.enabledPlugins ?? {}
  const installed = json(join(home, '.claude', 'plugins', 'installed_plugins.json'), installedSchema)?.plugins ?? {}
  return Object.entries(installed).flatMap(([key, installs]) => enabled[key] !== true ? []
    : installs.filter(item => item.scope === 'user').map(item => ({ id: key.split('@')[0]!, dir: item.installPath })))
}

/** Codex keeps one table per plugin in its settings and one folder per version in its cache. */
function codexPlugins(home: string): Plugin[] {
  const lines = attempt(() => readFileSync(join(home, '.codex', 'config.toml'), 'utf8').split(/\r?\n/u), [])
  return lines.flatMap((line, i) => {
    const key = /^\[plugins\."([^"/\\]+)@([^"/\\]+)"\]$/u.exec(line.trim())
    const rest = lines.slice(i + 1)
    const end = rest.findIndex(next => next.trim().startsWith('['))
    if (!key || !(end < 0 ? rest : rest.slice(0, end)).some(next => /^enabled\s*=\s*true$/u.test(next.trim()))) return []
    const versions = join(home, '.codex', 'plugins', 'cache', key[2]!, key[1]!)
    const latest = folders(versions).map(name => join(versions, name)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]
    return latest ? [{ id: key[1]!, dir: latest }] : []
  })
}

function antigravityPlugins(home: string): Plugin[] {
  const dir = join(home, '.gemini', 'config', 'plugins')
  return folders(dir).map(id => ({ id, dir: join(dir, id) }))
}

const manifestSchema = z.object({ skills: z.union([z.string(), z.array(z.string())]).optional() })

/** A plugin names its skill folders in its manifest, or keeps them all under `skills`. */
function pluginSkillFolders({ dir }: Plugin): string[] {
  const declared = ['.claude-plugin', '.codex-plugin'].map(name => json(join(dir, name, 'plugin.json'), manifestSchema)?.skills).find(Boolean)
  return [declared ?? 'skills'].flat().map(path => resolve(dir, path))
    .filter(path => isInsideDirectory(path, resolve(dir)))
    .flatMap(path => [path, ...folders(path).map(name => join(path, name))])
}

/** Skills in the agents' own folders and plugins, which the product never writes to. */
export function inheritedSkills(home = homedir()): InheritedSkill[] {
  const own = globalSkillRoots(home).filter(root => root.id !== 'shared').flatMap(({ id, dir }) =>
    [...folders(dir).map(name => join(dir, name)), ...folders(join(dir, '.system')).map(name => join(dir, '.system', name))]
      .map(folder => ({ program: id, folder, plugin: undefined as string | undefined })))
  const plugins = ([['claude', claudePlugins], ['codex', codexPlugins], ['antigravity', antigravityPlugins]] as const)
    .flatMap(([program, find]) => find(home).flatMap(plugin => pluginSkillFolders(plugin).map(folder => ({ program, folder, plugin: plugin.id }))))
  const shared = attempt(() => realpathSync(join(home, '.agents', 'skills')), '')
  const seen = new Set<string>()
  return [...own, ...plugins].flatMap(({ program, folder, plugin }): InheritedSkill[] => {
    // A link into the shared folder is the shared skill, which is listed as such.
    const path = attempt(() => realpathSync(join(folder, 'SKILL.md')), '')
    if (!path || seen.has(`${program}:${path}`) || (shared && isInsideDirectory(path, shared))) return []
    seen.add(`${program}:${path}`)
    const summary = attempt(() => readSkillSummary(path, { dir: folder, layer: 'user', source: 'cli' }), null)
    return summary ? [{ name: summary.name, description: summary.description, path, program: LABELS[program] ?? program, ...(plugin ? { plugin } : {}) }] : []
  }).sort((a, b) => a.name.localeCompare(b.name))
}

/** The text of a listed skill. */
export function skillText(path: string): string | null {
  return attempt(() => readSkillFile(path)?.data.toString('utf8') ?? null, null)
}
