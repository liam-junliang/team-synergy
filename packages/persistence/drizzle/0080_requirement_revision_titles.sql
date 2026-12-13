-- A current title cannot identify a past revision. Leave existing history untouched.
-- The writer records a legacy head's known title before advancing it for the first time.
ALTER TABLE "requirement_document_revisions" ADD COLUMN "title" text;
