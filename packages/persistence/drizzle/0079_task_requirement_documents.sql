-- Existing links intentionally stay nullable. The original primary pin is still held by tasks.
-- A secondary document's version at task creation cannot be inferred from its current head.
ALTER TABLE "task_requirements"
  ADD COLUMN "source_document_revision_id" bigint
  CONSTRAINT "fk_task_requirements_source_document_revision" REFERENCES "requirement_document_revisions"("id");
--> statement-breakpoint
CREATE INDEX "idx_task_requirements_source_document_revision"
  ON "task_requirements" ("source_document_revision_id")
  WHERE "source_document_revision_id" IS NOT NULL;
