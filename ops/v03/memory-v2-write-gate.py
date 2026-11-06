#!/usr/bin/env python3
"""Short cutover gate: no new model generation while the old backend drains.
No original row is changed. All DDL is transactional and removed at completion.
"""
INSTALL="""BEGIN;
SET LOCAL lock_timeout='2s'; SET LOCAL statement_timeout='5s';
LOCK TABLE generation IN SHARE ROW EXCLUSIVE MODE;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM generation WHERE status NOT IN ('completed','failed','aborted')) THEN RAISE EXCEPTION 'active_generation'; END IF;
 IF EXISTS(SELECT 1 FROM rotation_task_v1 WHERE status='running') OR EXISTS(SELECT 1 FROM wakeup_run_v1 WHERE status='running') OR EXISTS(SELECT 1 FROM reading_work_v1 WHERE status='running') OR EXISTS(SELECT 1 FROM voice_job_v1 WHERE status IN ('pending','processing')) THEN RAISE EXCEPTION 'active_background_task'; END IF;
END $$;
CREATE FUNCTION yanlan_release_generation_gate_v2() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION USING ERRCODE='55000',MESSAGE='Yanlan brief release maintenance; request not dispatched'; END $$;
CREATE TRIGGER yanlan_release_generation_gate_v2 BEFORE INSERT ON generation FOR EACH ROW EXECUTE FUNCTION yanlan_release_generation_gate_v2();
CREATE TRIGGER yanlan_release_voice_gate_v2 BEFORE INSERT ON voice_job_v1 FOR EACH ROW EXECUTE FUNCTION yanlan_release_generation_gate_v2();
COMMIT;
"""
REMOVE="""BEGIN; SET LOCAL lock_timeout='2s'; SET LOCAL statement_timeout='5s';
DROP TRIGGER yanlan_release_generation_gate_v2 ON generation;
DROP TRIGGER yanlan_release_voice_gate_v2 ON voice_job_v1;
DROP FUNCTION yanlan_release_generation_gate_v2(); COMMIT;
"""
