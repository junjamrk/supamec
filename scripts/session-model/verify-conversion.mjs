import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { validateMemfsWrite } from '../../core/knowledge/memfs-guards.ts'
import { crc32, deflateRawSync } from 'node:zlib'
import assert from 'node:assert/strict'
import { convertDocument, DocumentConversionError, skipPath } from '../../core/knowledge/ingest/document.ts'

function convert(path, source, mediaType) {
  const bytes = typeof source === 'string' ? Buffer.from(source) : source
  return convertDocument({ path, bytes, mediaType })
}

function rejects(code, ...args) {
  assert.throws(() => convert(...args), error =>
    error instanceof DocumentConversionError && error.code === code && error.message === code)
}

function checkChunks({ title, text, chunks }) {
  assert.ok(title.trim() && title.isWellFormed() && title.length <= 200)
  assert.ok(chunks.length > 0)
  let cursor = 0
  let line = 1
  for (const chunk of chunks) {
    assert.ok(chunk.text.trim() && chunk.text.isWellFormed())
    assert.ok(chunk.text.length <= 1600 && Buffer.byteLength(chunk.text) <= 2000)
    const offset = text.indexOf(chunk.text, cursor)
    assert.ok(offset >= cursor)
    const skipped = text.slice(cursor, offset)
    assert.equal(skipped.trim(), '')
    line += skipped.split('\n').length - 1
    assert.equal(chunk.startLine, line)
    line += chunk.text.split('\n').length - 1
    assert.equal(chunk.endLine, line)
    cursor = offset + chunk.text.length
  }
  assert.equal(text.slice(cursor).trim(), '')
}

for (const path of ['.env', 'src/.env.local', '.ssh/config', '.git/config', 'a/.aws/credentials', 'node_modules/test/a.js',
  'dist/bundle.js', 'id_ed25519', 'ID_RSA.pub', 'config/credentials.json', 'a/secrets.yaml', 'key.pem.bak', 'foo.p12',
  '../file', 'prod.env', 'AKIA' + 'X'.repeat(16) + '.txt', 'a/../b', 'a\\..\\b', '/etc/passwd', 'C:\\tmp\\x', 'a/%2e%2E/b', 'a\0b', 'a/\u202ex.txt', '']) {
  assert.equal(skipPath(path), true, path)
  rejects('unsafe_path', path, 'hello')
}
for (const path of ['README', 'docs/说明.md', 'LICENSE', 'Makefile', 'packages/src/main.tsx', 'fixtures/public.json',
  './src/README.md', 'notes/👩‍💻.txt', 'src/secretless-sandbox.ts', 'test/fixtures/example.py', 'demo/sample.unknown']) {
  assert.equal(skipPath(path), false, path)
  const source = 'public example\nconst token = process.env.ACCESS_TOKEN\ncommit adab26263d7c75dc51a18ec449bb35600bdf4903'
  assert.equal(convert(path, source).text, source)
}
const declaration = 'interface Login { token: string; password: string }\nconst secret = process.env.TEST_SECRET'
assert.equal(convert('src/login.ts', declaration).text, declaration)
for (const secret of ['-----BEGIN OPENSSH PRIVATE KEY-----', 'ghp_' + 'z'.repeat(36), 'sk-proj-' + 'x'.repeat(40),
  'password=string', 'password: "string"', 'password=p@ssw0rd!', 'AWS_SECRET_ACCESS_KEY=hidden-value', 'AWS_ACCESS_KEY_ID=AKIA' + 'X'.repeat(16), 'Authorization: Bearer ' + 'a'.repeat(32), 'api_key=hidden-value',
  '{"password":"my-password"}', 'https://user:password@example.invalid/']) {
  rejects('secret', 'src/check.txt', 'public\n'.repeat(4000) + secret)
}
for (const source of ['looks fine\0no', '%PDF-1.5', 'GIF89a', 'PK\x03\x04', '\x7fELF', Buffer.of(0xc0, 0x80)]) {
  rejects('binary', 'source.md', source)
}
rejects('unsupported', 'preview.png', 'text')
rejects('unsupported', 'preview.txt', 'text', 'image/jpeg')
rejects('empty', 'note.md', '   \r\n ')
rejects('too_large', 'long.txt', 'a'.repeat(2_000_001))
rejects('too_large', 'giant-cluster.txt', 'a' + '\u0301'.repeat(1600))
rejects('too_large', 'large.md', new Uint8Array(8 * 1024 * 1024 + 1))

const markdown = '\n# Project 状态\n\n' + 'Repeated details.\n'.repeat(2000) + '\n## Decisions\n\n唯一的决定是蓝色。'
const project = convert('notes.md', '\ufeff' + markdown.replaceAll('\n', '\r\n'))
assert.equal(project.title, 'Project 状态')
assert.equal(project.text, markdown)
checkChunks(project)
const decision = project.chunks.find(chunk => chunk.text.includes('唯一的决定'))
assert.ok(decision.startLine <= 2007 && decision.endLine === 2007)
assert.deepEqual(convert('notes.md', markdown), project)

const source = 'export const answer = 42\n'.repeat(1600) + 'export const tail = "🧪"'
const code = convert('src/public.ts', source)
assert.equal(code.text, source)
assert.equal(code.chunks.at(-1).endLine, 1601)
checkChunks(code)
const sections = convert('readme.md', 'A'.repeat(1000) + '\n\n## Next\n' + 'B'.repeat(1100))
assert.ok(sections.chunks[1].text.startsWith('## Next'))
for (const unit of ['👩🏽‍🚀', '𠀀', 'e\u0301', '🇸🇬', '没有空格的中文句子！', 'a']) {
  const single = convert('资料.txt', unit.repeat(24001))
  checkChunks(single)
  for (const chunk of single.chunks) {
    assert.equal(chunk.text.length % unit.length, 0)
    assert.equal(chunk.startLine, 1)
    assert.equal(chunk.endLine, 1)
  }
}

// Report independent storage policy decisions without writing to a brain.
const digest = (algorithm, encoding = 'hex') => createHash(algorithm).update(source).digest(encoding)
const probes = {
  declaration,
  tokenType: 'interface Login { token: string }',
  passwordType: 'interface Login { password: string }',
  sha1: digest('sha1'),
  sha256: digest('sha256'),
  sha512: digest('sha512'),
  integrity: 'sha512-' + digest('sha512', 'base64'),
  longCode: ('export const hash = "' + digest('sha512') + '"\n').repeat(200),
}
for (const [name, sample] of Object.entries(probes)) {
  const result = convert('src/public.ts', sample)
  assert.equal(result.text, sample)
  checkChunks(result)
  for (const brain of ['work', 'private']) {
    const issues = new Set(result.chunks.flatMap(({ text }) => validateMemfsWrite({
      brain, repoDir: tmpdir(), relPath: 'pages/public.md', writer: 'external', nextContent: text,
    }).map(v => v.code)))
    assert.equal(issues.has('max_file_chars'), false)
    if (issues.size) console.log('MemFS', brain, name, [...issues].join(','))
  }
}

assert.equal(convert('notes.txt', Buffer.from('d6d0cec4', 'hex'), 'text/plain; charset=GB18030').text, '中文')
const table = convert('data.csv', '\ufeffname,remark\r\n范,"a, b and ""c"""\r\nAda,"line one\r\nline two"')
assert.equal(table.text, 'name\tremark\n范\ta, b and "c"\nAda\tline one\nline two')
assert.equal(table.chunks.at(-1).endLine, 4)
checkChunks(table)
assert.equal(convert('export', Buffer.from('\ufeff名称\t"数据"', 'utf16le'), 'text/tab-separated-values').text, '名称\t数据')
rejects('malformed', 'table.csv', 'name,"unclosed')
const web = convert('article', '<!doctype html><head><title>Q&amp;A &#x1F4AB;</title></head>' +
  '<body><h1>引言</h1><p data-id="1 > 0" onclick="bad()">讨论 <b>R&amp;D</b> &#65;.</p>' +
  '<script>if (a<b) fetch("https://example.invalid")</script><!-- hidden --><style>bad</style>' +
  '<iframe src="https://example.invalid">bad</iframe><svg>bad</svg><ul><li>Done</li></ul></body>', 'Text/HTML; charset=UTF-8')
assert.equal(web.title, 'Q&A 💫')
assert.match(web.text, /# 引言\s+讨论 R&D A\.\s+- Done/u)
assert.doesNotMatch(web.text, /hidden|<|bad|invalid|onclick|fetch/u)
checkChunks(web)
assert.equal(convert('site.html', '<p>before</p><script>bad').text, 'before')
rejects('empty', 'site.html', '<script>bad</script>')
rejects('malformed', 'site.html', '<p>&#xD800;</p>')
rejects('secret', 'site.html', '<title>api_key=sensitive</title><p>public</p>')

// Assemble small, independent ZIP records so invalid declarations and CRCs are testable too.
function archive(...parts) {
  const local = [], central = []
  let offset = 0
  for (const [key, xml, options = {}] of parts) {
    const name = Buffer.from(key)
    const content = Buffer.from(xml)
    const data = options.stored ? content : deflateRawSync(content)
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(options.flags ?? 0, 6)
    header.writeUInt16LE(options.stored ? 0 : 8, 8)
    header.writeUInt32LE(options.crc ?? crc32(content), 14)
    header.writeUInt32LE(data.length, 18)
    header.writeUInt32LE(options.size ?? content.length, 22)
    header.writeUInt16LE(name.length, 26)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50)
    entry.writeUInt16LE(20, 4)
    header.copy(entry, 6, 4, 30)
    entry.writeUInt32LE(offset, 42)
    local.push(header, name, data)
    central.push(entry, name)
    offset += header.length + name.length + data.length
  }
  const footer = Buffer.alloc(22)
  const directory = Buffer.concat(central)
  footer.writeUInt32LE(0x06054b50)
  footer.writeUInt16LE(parts.length, 8)
  footer.writeUInt16LE(parts.length, 10)
  footer.writeUInt32LE(directory.length, 12)
  footer.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, directory, footer])
}

const word = 'word/document.xml'
const doc = '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="w"><w:body>' +
  '<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>项目 &amp; 进度</w:t></w:r></w:p>' +
  '<w:p><w:r><w:t>Team</w:t><w:tab/><w:t>42</w:t><w:br/><w:t>Ready</w:t></w:r>' +
  '<w:del><w:r><w:t>deleted</w:t></w:r></w:del><w:instrText>not a link</w:instrText></w:p>' +
  '</w:body></w:document>'
const zipped = archive([word, doc], ['word/_rels/document.xml.rels', '<link target="https://example.invalid" />'])
const office = convert('project.docx', new Uint8Array(zipped.buffer, zipped.byteOffset, zipped.byteLength))
assert.equal(office.title, '项目 & 进度')
assert.equal(office.text, '# 项目 & 进度\nTeam\t42\nReady')
checkChunks(office)
assert.deepEqual(convert('upload', archive([word, doc, { stored: true }]),
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document'), office)

const slide = text => '<p:sld xmlns:p="p" xmlns:a="a"><a:p><a:r><a:t>' + text + '</a:t></a:r></a:p></p:sld>'
const slides = convert('talk.pptx', archive(
  ['ppt/slides/slide10.xml', slide('Last')], ['ppt/slides/slide2.xml', slide('First')],
  ['ppt/notesSlides/notesSlide1.xml', slide('not shown')]))
assert.equal(slides.text, '## Slide 2\nFirst\n\n## Slide 10\nLast')
checkChunks(slides)
const shared = '<sst><si><r><t>共享</t></r><r><t>文字</t></r></si></sst>'
const sheet = 'xl/worksheets/sheet1.xml'
const rows = '<worksheet><sheetData><row><c t="s"><v>0</v></c><c t="inlineStr"><is><t>A</t></is></c>' +
  '<c><f>WEBSERVICE("https://example.invalid")</f><v>4</v></c></row></sheetData></worksheet>'
const book = convert('book.xlsx', archive([sheet, rows], ['xl/sharedStrings.xml', shared]))
assert.equal(book.text, '## Sheet 1\n共享文字\tA\t4')
checkChunks(book)
const sparse = '<worksheet><row><c r="A1"><v>1</v></c><c r="C1"><v>3</v></c></row></worksheet>'
assert.equal(convert('items.xlsx', archive([sheet, sparse])).text, '## Sheet 1\n1\t\t3')

rejects('malformed', 'bad.docx', zipped.subarray(0, -1))
rejects('malformed', 'bad.docx', archive([word, doc], [word, doc]))
rejects('malformed', 'bad.docx', archive([word, doc], ['../escape', 'x']))
rejects('malformed', 'bad.docx', archive([word, doc, { crc: 0 }]))
rejects('unsupported', 'bad.docx', archive([word, doc, { flags: 1 }]))
rejects('unsupported', 'bad.docx', archive([word, doc], ['word/vbaProject.bin', 'macro']))
rejects('malformed', 'bad.docx', archive([word, '<!DOCTYPE x [<!ENTITY a SYSTEM "file:///no">]>' + doc]))
rejects('malformed', 'bad.docx', archive([word, '<w:document><w:t>text</w:document>']))
rejects('too_large', 'bad.docx', archive([word, '<document>' + '<a>'.repeat(65)]))
rejects('too_large', 'bad.docx', archive([word, doc, { size: 9 * 1024 * 1024 }]))
rejects('too_large', 'bad.docx', archive([word, 'z'.repeat(100_000), { size: 8 }]))
rejects('too_large', 'bad.xlsx', archive(
  ['xl/sharedStrings.xml', '<sst><si><t>' + 'a'.repeat(32_000) + '</t></si></sst>'],
  [sheet, '<worksheet><row>' + '<c t="s"><v>0</v></c>'.repeat(70) + '</row></worksheet>']))
console.log('Verified text, Unicode, line citations, CSV/TSV, HTML, DOCX, PPTX, XLSX, credential rejection and conversion limits.')
