import type { Migration } from './runner.ts'

export const readingPromotionMigration: Migration = {
  id: '081-reading-promotion',
  dependsOn: ['080-reading-work'],
  sql: `
    CREATE TABLE IF NOT EXISTS reading_benchmarks (
      owner TEXT NOT NULL, judge TEXT NOT NULL, rubric TEXT NOT NULL,
      run TEXT NOT NULL, completed INTEGER NOT NULL, last_call TEXT, received INTEGER NOT NULL,
      samples TEXT NOT NULL CHECK(json_valid(samples)), scores TEXT CHECK(json_valid(scores)),
      PRIMARY KEY(owner,judge,rubric)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS reading_pairs (
      seq INTEGER PRIMARY KEY, owner TEXT NOT NULL, rubric TEXT NOT NULL, incumbent TEXT NOT NULL,
      challenger TEXT NOT NULL, sample TEXT NOT NULL, language TEXT NOT NULL, observed_at INTEGER NOT NULL,
      expected TEXT NOT NULL CHECK(json_valid(expected)), observed TEXT NOT NULL CHECK(json_valid(observed)),
      behavior INTEGER, response INTEGER, primary_call TEXT NOT NULL, shadow_call TEXT NOT NULL,
      UNIQUE(owner,rubric,incumbent,challenger,sample)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS reading_pairs_recent ON reading_pairs(owner,rubric,incumbent,challenger,seq);
    CREATE TABLE IF NOT EXISTS reading_promotions (
      owner TEXT NOT NULL, rubric TEXT NOT NULL, incumbent TEXT NOT NULL, challenger TEXT NOT NULL,
      kind TEXT NOT NULL, status TEXT NOT NULL, checked_seq INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      scores TEXT NOT NULL CHECK(json_valid(scores)), PRIMARY KEY(owner,rubric,incumbent,challenger,kind)
    ) STRICT;
  `,
}
