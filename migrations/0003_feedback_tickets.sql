-- Reviewer feedback tickets (chapter-fix / guidance) consumed by the local writer.
-- payload_json: structured data such as patches [{find, replace}] or until_chapter.
-- result: outcome text written back by the local writer. source: who filed the ticket.

ALTER TABLE feedback_notes ADD COLUMN payload_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE feedback_notes ADD COLUMN result TEXT NOT NULL DEFAULT '';
ALTER TABLE feedback_notes ADD COLUMN source TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_feedback_type_status ON feedback_notes(target_type, status, created_at ASC);
