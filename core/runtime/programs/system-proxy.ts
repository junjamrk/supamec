import { execFile } from 'node:child_process'
import { validateProxyUrl, type InstallProgramOptions } from './install.ts'

const PROXY_KEYS = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy']

/** The proxy variables that match `scutil --proxy`. Empty when macOS uses no HTTP proxy. */
export function parseSystemProxy(text: string): Record<string, string> {
  const value = (key: string) => new RegExp(`^\\s*${key} : (\\S+)\\s*$`, 'mu').exec(text)?.[1]
  const proxy = (scheme: 'HTTP' | 'HTTPS') => {
    const host = value(scheme + 'Proxy')
    const port = value(scheme + 'Port')
    return value(scheme + 'Enable') === '1' && host && port ? validateProxyUrl(`http://${host}:${port}`) : undefined
  }
  const https = proxy('HTTPS') ?? proxy('HTTP')
  if (!https) return {}
  const list = /ExceptionsList : <array> \{([^}]*)\}/u.exec(text)?.[1] ?? ''
  // Proxy variables take names and suffixes. Address ranges and `<local>` have no equivalent there.
  const direct = [...list.matchAll(/^\s*\d+ : (\S+)\s*$/gmu)]
    .map(match => match[1]!.replace(/^\*\./u, '.')).filter(host => /^[\w.:-]+$/u.test(host))
  return {
    HTTPS_PROXY: https, HTTP_PROXY: proxy('HTTP') ?? https,
    NO_PROXY: [...new Set(['localhost', '127.0.0.1', '::1', ...direct])].join(','),
  }
}

function read(): Promise<Record<string, string>> {
  if (process.platform !== 'darwin' || process.env.MEC_NETWORK_DISABLED === '1') return Promise.resolve({})
  return new Promise(done => {
    execFile('/usr/sbin/scutil', ['--proxy'], { timeout: 3_000, encoding: 'utf8' },
      (error, stdout) => done(error ? {} : parseSystemProxy(stdout)))
  })
}

/**
 * A download follows the proxy the owner set for the product, else the one in the environment, else the one
 * macOS uses. An app opened from the Finder has no proxy variables, so the last case is the common one.
 */
export async function withSystemProxy<T extends InstallProgramOptions>(options: T): Promise<T> {
  const env = options.env ?? process.env
  if (options.proxyUrl?.trim() || PROXY_KEYS.some(key => env[key]?.trim())) return options
  return { ...options, env: { ...env, ...await read() } }
}
