import type { DatabaseSync } from 'node:sqlite'
import type { BrainKind } from './trust.ts'
import {
  PageSearchStore,
  type KBIndexDocument,
  type KBSearchHit,
  type KBSearchQuery,
  type TypedWikilink,
  type WikilinkRelation,
} from './vectorless-kb-store.ts'

export {
  PageSearchStore,
  type KBIndexDocument,
  type KBSearchHit,
  type KBSearchQuery,
  type TypedWikilink,
  type WikilinkRelation,
}

export interface PageIndexStats {
  brain: BrainKind
  backend: 'sqlite_fts'
  dbPath: string
  repoDir: string
  docCount: number
  linkCount: number
}

export class PageSearch {
  readonly backend = 'sqlite_fts' as const
  readonly brain: BrainKind
  readonly dbPath: string
  readonly repoDir: string
  private readonly store: PageSearchStore

  constructor(options: {
    brain: BrainKind
    dbPath: string
    repoDir: string
  }) {
    this.brain = options.brain
    this.dbPath = options.dbPath
    this.repoDir = options.repoDir
    this.store = new PageSearchStore({
      brain: options.brain,
      dbPath: options.dbPath,
    })
  }

  getDatabase(): DatabaseSync {
    return this.store.getDatabase()
  }

  async init(): Promise<void> {
    // PageSearchStore initializes schema & brain isolation tag eagerly in constructor.
  }

  async upsertDocument(doc: KBIndexDocument): Promise<void> {
    this.store.upsert(doc)
  }

  async deleteDocument(slug: string): Promise<boolean> {
    return this.store.remove(slug)
  }

  async getDocument(slug: string): Promise<KBSearchHit | null> {
    return this.store.get(slug)
  }

  async listDocuments(opts?: { maxSensitivity?: 'normal' | 'l4' | 'unknown', isExternalCaller?: boolean }): Promise<KBSearchHit[]> {
    return this.store.list(opts)
  }

  async query(query: KBSearchQuery): Promise<KBSearchHit[]> {
    return this.store.search(query)
  }

  replaceScopedGroup(group: string, docs: readonly KBIndexDocument[]) {
    if (!/^(?:scoped|documents)\/[a-z0-9-]+$/.test(group) || docs.some(doc => !doc.slug.startsWith(group + '/'))) {
      throw new Error('Invalid knowledge group')
    }
    return this.store.replaceAll(docs, group)
  }

  async reindexAll(docs: readonly KBIndexDocument[]): Promise<{ indexed: number }> {
    return this.store.replaceAll(docs)
  }

  async stats(): Promise<PageIndexStats> {
    const s = this.store.stats()
    return {
      brain: this.brain,
      backend: this.backend,
      dbPath: this.dbPath,
      repoDir: this.repoDir,
      docCount: s.docCount,
      linkCount: s.linkCount,
    }
  }

  close(): void {
    this.store.close()
  }
}
