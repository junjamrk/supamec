import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DualBrainKB, extractWikilinks } from '../../core/knowledge/dual-brain.ts'
import { publicBrainPath } from '../../core/knowledge/memfs-guards.ts'

function inspect() {
  const dir = mkdtempSync(join(tmpdir(), 'G1-path-'))
  const kb = new DualBrainKB({ baseDir: join(dir, 'brains'), versionPages: false })
  try {
    const work = kb.workBrainDir
    const secret = join(dir, 'outside.md')
    const inside = join(work, 'scoped', 'demo.md')
    mkdirSync(join(work, 'scoped'))
    writeFileSync(inside, '受限正文')
    writeFileSync(secret, '库外正文')
    writeFileSync(join(work, 'normal.md'), '# 正常')
    symlinkSync(secret, join(work, 'escape.md'))
    symlinkSync(dir, join(work, 'alias'))
    symlinkSync(inside, join(work, 'scoped-alias.md'))
    assert.deepEqual(extractWikilinks('[[../../x]] [[.git/config]] [[a/../b]] [[ok]]'), ['ok'])
    assert.equal(kb.memfs.readFile('work', 'normal.md'), '# 正常')
    assert.equal(kb.memfs.readFile('work', 'absent.md'), null)
    assert.equal(kb.memfs.readFile('work', 'scoped-alias.md'), null)
    for (const slug of ['escape', 'alias/outside']) {
      const calls = [
        () => publicBrainPath(work, join(work, slug + '.md')),
        () => kb.memfs.readFile('work', slug + '.md'),
        () => kb.readPage('work', slug, 'owner'),
        () => kb.workPageIndex.readSection(slug, 1, 5),
      ]
      const results = calls.map(read => {
        try {
          const value = read()
          return value === null || value === '' ? value : '意外返回了正文'
        } catch (error) {
          return error.message.split(':')[0]
        }
      })
      console.log(slug, '路径校验、文件、页面、章节', JSON.stringify(results))
      assert.equal(results.includes('意外返回了正文'), false)
      assert.deepEqual(results.slice(1), ['Path traversal blocked', 'Path traversal blocked', ''])
    }
  } finally {
    kb.close()
  }
}
inspect()
