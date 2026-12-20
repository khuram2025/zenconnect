BEGIN;
SET LOCAL lock_timeout='3s';
DO $$ BEGIN IF (SELECT count(*) FROM ai_credentials WHERE provider='openrouter' AND tenant_id IS NULL AND status='ok')<>1 THEN RAISE EXCEPTION 'Expected one active managed provider'; END IF; END $$;
INSERT INTO ai_platform_settings(tasks)
SELECT jsonb_build_object('admin-assistant',jsonb_build_object('targets',jsonb_build_array(jsonb_build_object('credential_id',id,'model','deepseek/deepseek-v4.1-flash-1214','options','{"reasoning":{"enabled":false}}'::jsonb)))) FROM ai_credentials WHERE provider='openrouter' AND tenant_id IS NULL AND status='ok'
ON CONFLICT(id) DO UPDATE SET tasks=ai_platform_settings.tasks||excluded.tasks,updated_at=now() WHERE NOT (ai_platform_settings.tasks?'admin-assistant');
SELECT tasks#>>'{admin-assistant,targets,0,model}' FROM ai_platform_settings;
COMMIT;
