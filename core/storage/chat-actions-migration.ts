import { replyTablesSql } from './reply-waits.ts'

// Copy dependent reply proofs with their original sequence numbers in the migration runner's transaction.
export const chatActionsMigration={id:'021-chat-actions',dependsOn:['019-reply-waits','020-chat-intake'],sql:`
  ALTER TABLE reply_wait_checks RENAME TO previous_reply_checks;
  ALTER TABLE reply_waits RENAME TO previous_reply_waits;
  ALTER TABLE obligation_actions RENAME TO previous_actions;
  DROP INDEX reply_wait_checks_request;
  DROP INDEX reply_wait_parent;
  CREATE TABLE obligation_actions(
    owner TEXT NOT NULL, request_id TEXT NOT NULL, obligation TEXT NOT NULL, seq INTEGER NOT NULL,
    epoch TEXT NOT NULL, phase TEXT NOT NULL, accepted_at INTEGER NOT NULL, payload TEXT NOT NULL,
    business_ref TEXT REFERENCES personal_obligations(id), chat_scope TEXT, chat_version TEXT, chat_root TEXT,
    PRIMARY KEY(owner,request_id), UNIQUE(obligation,seq),
    FOREIGN KEY(chat_scope,chat_version,chat_root) REFERENCES chat_signals(scope,version,anchor),
    CHECK((business_ref IS NOT NULL AND business_ref=obligation AND chat_scope IS NULL AND chat_version IS NULL AND chat_root IS NULL)
       OR (business_ref IS NULL AND chat_scope IS NOT NULL AND chat_version IS NOT NULL AND chat_root IS NOT NULL)));
  CREATE TRIGGER validate_chat_action BEFORE INSERT ON obligation_actions WHEN NEW.chat_scope IS NOT NULL AND NOT EXISTS
    (SELECT 1 FROM chat_signals WHERE scope=NEW.chat_scope AND version=NEW.chat_version AND anchor=NEW.chat_root AND root=anchor AND item=NEW.obligation)
    BEGIN SELECT RAISE(ABORT,'Unknown chat obligation'); END;
  ${replyTablesSql}
  INSERT INTO obligation_actions SELECT owner,request_id,obligation,seq,epoch,phase,accepted_at,payload,obligation,NULL,NULL,NULL FROM previous_actions;
  INSERT INTO reply_waits SELECT * FROM previous_reply_waits;
  INSERT INTO reply_wait_checks SELECT * FROM previous_reply_checks;
  DROP TABLE previous_reply_checks;
  DROP TABLE previous_reply_waits;
  DROP TABLE previous_actions;
  `}
