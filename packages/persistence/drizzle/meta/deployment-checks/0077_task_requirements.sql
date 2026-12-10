-- Each legacy primary requirement must be carried into its ordered association.
SELECT 1 / (NOT EXISTS (
  SELECT 1
  FROM public.tasks AS task
  WHERE task.requirement_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1
      FROM public.task_requirements AS link
      WHERE link.task_id = task.id
        AND link.requirement_id = task.requirement_id
        AND link.source_requirement_revision_id IS NOT DISTINCT FROM task.source_requirement_revision_id
        AND link.sort_order = 0
        AND link.created_at = task.created_at
    )
))::integer;
