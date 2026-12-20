-- A subscription is private to one paired phone. Never return it in a device list.
ALTER TABLE mobile_devices
  ADD COLUMN web_push jsonb,
  ADD COLUMN push_epoch bigint,
  ADD COLUMN push_subscriber bigint,
  ADD COLUMN push_until timestamptz,
  ADD CONSTRAINT push_requires_phone CHECK (web_push IS NULL OR
    (platform='web' AND session_hash IS NOT NULL AND signed_out_at IS NULL AND
     push_epoch IS NOT NULL AND push_subscriber IS NOT NULL AND push_until IS NOT NULL));
CREATE INDEX mobile_push_line ON mobile_devices (tenant_id,push_subscriber) WHERE web_push IS NOT NULL;

CREATE FUNCTION clear_phone_push() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.session_hash IS DISTINCT FROM OLD.session_hash OR NEW.signed_out_at IS NOT NULL THEN
    NEW.web_push=NULL;
    NEW.push_epoch=NULL;
    NEW.push_subscriber=NULL;
    NEW.push_until=NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER phone_signout BEFORE UPDATE OF session_hash,signed_out_at ON mobile_devices
FOR EACH ROW EXECUTE FUNCTION clear_phone_push();
