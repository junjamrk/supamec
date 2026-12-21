import type { Migration } from './runner.ts'

// Receipt keys are automation.<occurrence hash>.<plan hash>. Keep evidence for
// a paused occurrence, but do not revive an obsolete plan if its text is restored.
export const routineWaitMigration: Migration = {
  id: '085-reading-routine-waits',
  dependsOn: ['084-reading-history'],
  sql: `
    CREATE TRIGGER IF NOT EXISTS reading_plan_changed
    AFTER UPDATE OF plan_json, agent_spec_id, kind, match_json, title ON routines
    WHEN OLD.plan_json IS NOT NEW.plan_json OR OLD.agent_spec_id IS NOT NEW.agent_spec_id
      OR OLD.kind IS NOT NEW.kind OR OLD.match_json IS NOT NEW.match_json OR OLD.title IS NOT NEW.title
    BEGIN
      UPDATE automation_runs SET state='interrupted', reason='automation_changed'
      WHERE owner=OLD.owner AND routine_id=OLD.routine_id AND state='failed'
        AND usage_key IS NOT NULL AND reason GLOB 'reading_wait_*';
      DELETE FROM reading_maintenance WHERE owner=OLD.owner AND job='automation.silent.' || OLD.routine_id;
    END;
    CREATE TRIGGER IF NOT EXISTS reading_occurrence_closed
    AFTER UPDATE OF state ON automation_runs
    WHEN NEW.usage_key IS NOT NULL AND NEW.state IN ('idle','completed','interrupted')
    BEGIN
      DELETE FROM reading_maintenance WHERE owner=NEW.owner AND job GLOB 'automation.' || NEW.usage_key || '.*';
    END;
    CREATE TRIGGER IF NOT EXISTS reading_plan_removed
    BEFORE DELETE ON routines
    BEGIN
      DELETE FROM reading_maintenance WHERE owner=OLD.owner AND
        (job='automation.silent.' || OLD.routine_id OR (job GLOB 'automation.*' AND substr(job,12,64) IN (
          SELECT usage_key FROM automation_runs WHERE owner=OLD.owner AND routine_id=OLD.routine_id AND usage_key IS NOT NULL
        )));
    END;
  `,
}
