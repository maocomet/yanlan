-- Explicit isolated rehearsal / separately approved deployment step. No PUBLIC privileges.
\set ON_ERROR_STOP on
\if :{?app_role}
BEGIN;
GRANT SELECT,INSERT,UPDATE ON memory_relation_v2 TO :"app_role";
COMMIT;
\else
\echo 'app_role is required; no privileges changed'
\quit 1
\endif
