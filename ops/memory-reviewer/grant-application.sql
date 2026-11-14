\set ON_ERROR_STOP on
\if :{?app_role}
\else
\echo 'app_role is required; no grant performed'
\quit 3
\endif
BEGIN;
REVOKE ALL ON memory_reviewer_config_v1,memory_reviewer_run_v1,memory_reviewer_usage_v1 FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE,DELETE ON memory_reviewer_config_v1,memory_reviewer_run_v1,memory_reviewer_usage_v1 TO :"app_role";
REVOKE ALL ON memory_recall_legacy_settings_v1 FROM PUBLIC;
GRANT SELECT ON memory_recall_legacy_settings_v1 TO :"app_role";
COMMIT;
