-- Additive compatibility: legacy settings and task/history rows remain readable.
ALTER TABLE rotation_config_v1 ADD COLUMN auto_enabled boolean NOT NULL DEFAULT false,
 ADD COLUMN auto_observation jsonb;
--> statement-breakpoint
ALTER TABLE rotation_task_v1 DROP CONSTRAINT rotation_task_v1_mode_check;
--> statement-breakpoint
ALTER TABLE rotation_task_v1 ADD CONSTRAINT rotation_task_v1_mode_check CHECK(mode IN ('midnight','manual','auto'));
--> statement-breakpoint
ALTER TABLE rotation_task_v1 ADD COLUMN trigger_epoch_key text;
--> statement-breakpoint
CREATE UNIQUE INDEX rotation_auto_epoch_once_uq ON rotation_task_v1(conversation_id,trigger_epoch_key) WHERE mode='auto';
--> statement-breakpoint
ALTER TABLE rotation_task_v1 ADD CONSTRAINT rotation_auto_epoch_key_check CHECK(mode<>'auto' OR trigger_epoch_key IS NOT NULL);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION rotation_detach_conversation_v1() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='UPDATE' THEN
  IF OLD.deleted_at IS NOT NULL OR NEW.deleted_at IS NULL THEN RETURN NEW; END IF;
 END IF;
 UPDATE rotation_config_v1 SET conversation_id=NULL,enabled=false,auto_enabled=false,binding_revision=binding_revision+1,updated_at=now() WHERE conversation_id=OLD.id;
 UPDATE rotation_task_v1 SET cancel_requested=true,status=CASE WHEN status='running' THEN status ELSE 'cancelled' END,updated_at=now() WHERE conversation_id=OLD.id AND status IN ('queued','waiting','retry_wait','running');
 IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END $$;
