-- Run only in the verified Yanlan database, as the migration/table owner.
-- The application role already exists. Do not alter role attributes or PUBLIC privileges.
-- Additive, idempotent; does not change data or ownership. No DELETE/TRUNCATE/DDL grant.
BEGIN;
SET LOCAL lock_timeout = '3s';
GRANT SELECT, INSERT, UPDATE ON TABLE public.skill_package_v1, public.agent_skill_v1 TO "yanlan-v03";
GRANT SELECT, INSERT ON TABLE public.skill_file_v1 TO "yanlan-v03";
COMMIT;
