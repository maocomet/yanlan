-- Additive and repeatable. Apply as table owner only to the verified Yanlan DB.
-- No schema-wide/default ACL, DELETE, TRUNCATE or DDL grants.
BEGIN;
SET LOCAL lock_timeout = '3s';
GRANT SELECT, INSERT, UPDATE ON TABLE public.context_epoch_v1,
 public.rotation_config_v1, public.rotation_task_v1, public.rotation_part_v1,
 public.memory_review_v1 TO "yanlan-v03";
COMMIT;
