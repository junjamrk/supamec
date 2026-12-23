// 仅由本机 Pi 加载的目录扩展。没有会话、提示词、工具或推理调用。
import { writeSync } from 'node:fs'

export default async function listModels() {
  const key = process.env.SUPAMEC_PROVIDER_KEY
  const anthropic = process.env.SUPAMEC_WIRE === 'anthropic'
  const headers = anthropic ? { 'anthropic-version': '2023-06-01' } : {}
  if (key) headers[anthropic ? 'x-api-key' : 'authorization'] = anthropic ? key : 'Bearer ' + key
  let result
  try {
    const response = await fetch(process.env.SUPAMEC_CATALOG_URL, {
      headers, signal: AbortSignal.timeout(9_000), redirect: 'error',
    })
    if (!response.ok) {
      result = { error: [401, 403].includes(response.status) ? 'key_rejected' : 'provider_unreachable' }
    } else {
      let size = 0
      const chunks = []
      for await (const part of response.body) {
        size += part.byteLength
        if (size > 2_097_152) throw Error()
        chunks.push(part)
      }
      const { data, capabilities } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const ids = data.map(row => row.id)
      if (ids.some(id => typeof id !== 'string' || (key && id.includes(key)))) throw Error()
      result = { ids, decision: capabilities?.systemone ? 'systemone' : capabilities?.decisions ? 'openai' : undefined }
    }
  } catch {
    result = { error: 'provider_unreachable' }
  }
  const bytes = Buffer.from(JSON.stringify(result))
  for (let n = 0; n < bytes.length;) n += writeSync(1, bytes, n, bytes.length - n)
  process.exit(0)
}
