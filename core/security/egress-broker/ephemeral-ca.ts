import { createSign, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto'
import { isIP } from 'node:net'

const MAX_LEAF_CERT_CACHE = 256

function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len])
  const bytes: number[] = []
  let n = len
  while (n > 0) {
    bytes.unshift(n & 0xff)
    n >>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function derTag(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts)
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body])
}

function derSeq(...parts: Buffer[]): Buffer {
  return derTag(0x30, ...parts)
}

function derSet(...parts: Buffer[]): Buffer {
  return derTag(0x31, ...parts)
}

function derInt(buf: Buffer): Buffer {
  let b = buf.length === 0 ? Buffer.from([0]) : buf
  if ((b[0]! & 0x80) !== 0) {
    b = Buffer.concat([Buffer.from([0]), b])
  }
  return derTag(0x02, b)
}

function derBitStr(buf: Buffer): Buffer {
  return derTag(0x03, Buffer.from([0]), buf)
}

function derOctet(buf: Buffer): Buffer {
  return derTag(0x04, buf)
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map(Number)
  const out = [parts[0]! * 40 + parts[1]!]
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i]!
    const enc = [v & 0x7f]
    v >>= 7
    while (v > 0) {
      enc.unshift((v & 0x7f) | 0x80)
      v >>= 7
    }
    out.push(...enc)
  }
  return derTag(0x06, Buffer.from(out))
}

function derUtf8(s: string): Buffer {
  return derTag(0x0c, Buffer.from(s, 'utf8'))
}

function derUtcTime(d: Date): Buffer {
  const p = (n: number) => String(n).padStart(2, '0')
  const s = `${String(d.getUTCFullYear()).slice(-2)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`
  return derTag(0x17, Buffer.from(s, 'ascii'))
}

function derExplicit(num: number, inner: Buffer): Buffer {
  return derTag(0xa0 | num, inner)
}

function derName(cn: string): Buffer {
  return derSeq(derSet(derSeq(derOid('2.5.4.3'), derUtf8(cn))))
}

function toPem(der: Buffer, label: string): string {
  const b64 = der.toString('base64').match(/.{1,64}/g)?.join('\n') ?? ''
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`
}

function signX509Certificate(opts: {
  subjectCn: string
  issuerCn: string
  pubKey: KeyObject
  issuerPrivKey: KeyObject
  isCa: boolean
  sanHost?: string
  validDays?: number
}): string {
  const spki = opts.pubKey.export({ type: 'spki', format: 'der' }) as Buffer
  const serial = randomBytes(8)
  serial[0] = serial[0]! & 0x7f
  if (serial[0] === 0) serial[0] = 1
  const now = new Date(Date.now() - 60_000)
  const exp = new Date(Date.now() + (opts.validDays ?? 7) * 86_400_000)
  const sigAlg = derSeq(derOid('1.2.840.10045.4.3.2')) // ecdsa-with-SHA256
  const exts: Buffer[] = []
  if (opts.isCa) {
    exts.push(derSeq(derOid('2.5.29.19'), Buffer.from([0x01, 0x01, 0xff]), derOctet(derSeq(Buffer.from([0x01, 0x01, 0xff])))))
    exts.push(derSeq(derOid('2.5.29.15'), Buffer.from([0x01, 0x01, 0xff]), derOctet(derTag(0x03, Buffer.from([1, 0x06])))))
  } else {
    exts.push(derSeq(derOid('2.5.29.19'), Buffer.from([0x01, 0x01, 0xff]), derOctet(derSeq())))
    exts.push(derSeq(derOid('2.5.29.15'), Buffer.from([0x01, 0x01, 0xff]), derOctet(derTag(0x03, Buffer.from([7, 0x80])))))
    exts.push(derSeq(derOid('2.5.29.37'), derOctet(derSeq(derOid('1.3.6.1.5.5.7.3.1')))))
    if (opts.sanHost) {
      const ipKind = isIP(opts.sanHost)
      const sanEntry =
        ipKind === 4
          ? derTag(0x87, Buffer.from(opts.sanHost.split('.').map(Number)))
          : derTag(0x82, Buffer.from(opts.sanHost, 'ascii'))
      exts.push(derSeq(derOid('2.5.29.17'), derOctet(derSeq(sanEntry))))
    }
  }
  const tbs = derSeq(
    derExplicit(0, derInt(Buffer.from([2]))),
    derInt(serial),
    sigAlg,
    derName(opts.issuerCn),
    derSeq(derUtcTime(now), derUtcTime(exp)),
    derName(opts.subjectCn),
    spki,
    derExplicit(3, derSeq(...exts)),
  )
  const sig = createSign('sha256').update(tbs).sign(opts.issuerPrivKey)
  return toPem(derSeq(tbs, sigAlg, derBitStr(sig)), 'CERTIFICATE')
}

export interface EphemeralCertMaterial {
  keyPem: string
  certPem: string
}

export class EphemeralCaAuthority {
  readonly caCertPem: string
  private readonly caCn = 'SupaMec Ephemeral Sandbox CA'
  private readonly caPrivateKey: KeyObject
  private readonly leafCache = new Map<string, EphemeralCertMaterial>()

  constructor() {
    const caKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    this.caPrivateKey = caKeys.privateKey
    this.caCertPem = signX509Certificate({
      subjectCn: this.caCn,
      issuerCn: this.caCn,
      pubKey: caKeys.publicKey,
      issuerPrivKey: caKeys.privateKey,
      isCa: true,
      validDays: 30,
    })
  }

  getLeafMaterial(host: string): EphemeralCertMaterial {
    const cached = this.leafCache.get(host)
    if (cached) {
      // Refresh LRU ordering
      this.leafCache.delete(host)
      this.leafCache.set(host, cached)
      return cached
    }
    const leafKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const keyPem = leafKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
    const certPem = signX509Certificate({
      subjectCn: host.slice(0, 64),
      issuerCn: this.caCn,
      pubKey: leafKeys.publicKey,
      issuerPrivKey: this.caPrivateKey,
      isCa: false,
      sanHost: host,
      validDays: 7,
    })
    const material = { keyPem, certPem }
    if (this.leafCache.size >= MAX_LEAF_CERT_CACHE) {
      const oldest = this.leafCache.keys().next().value
      if (oldest) this.leafCache.delete(oldest)
    }
    this.leafCache.set(host, material)
    return material
  }
}
