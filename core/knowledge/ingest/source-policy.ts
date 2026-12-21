// Preserve all original bytes for indexing. Exclude only precisely typed fields and
// canonical dependency digests from the work-brain heuristics, never literal values.
const declaration = /(?:^|[;{,(])[ \t]*(?:readonly\s+)?(?:password|passwd|secret_key|api_secret|private_token)\s*:\s*(?:string|number|boolean|unknown)(?=[ \t]*(?:[;,})]|\r?$))/gmu
// A field initializer can follow the type on another line, even after comments.
const initializer = /^(?:\s|\/\/.*[\r\n\u2028\u2029]|\/\*(?:[^*]|\*(?!\/))*\*\/)*=/u
const integrity = /("integrity"[ \t]*:[ \t]*")sha512-([a-zA-Z0-9+/]{86}==)(")/gu

export function textForWorkBrainCheck(path: string, text: string) {
  if (/\.(?:[cm]?ts|tsx)$/iu.test(path)) {
    return text.replace(declaration, (match: string, offset: number) =>
      initializer.test(text.slice(offset + match.length)) ? match : ' '.repeat(match.length))
  }
  if (/(?:^|\/)(?:package-lock|npm-shrinkwrap)\.json$/u.test(path)) {
    return text.replace(integrity, (match, start: string, encoded: string, end: string) =>
      Buffer.from(encoded, 'base64').toString('base64') === encoded
        ? start + ' '.repeat(encoded.length + 7) + end
        : match)
  }
  return text
}
