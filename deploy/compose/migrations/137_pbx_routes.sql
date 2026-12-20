-- Apply in a transaction before updating the provisioner and management console.
ALTER TABLE ring_groups DROP CONSTRAINT ring_groups_ring_seconds_check,
 ADD CONSTRAINT ring_groups_ring_seconds_check CHECK(ring_seconds BETWEEN 1 AND 300);
ALTER TABLE did_numbers DROP CONSTRAINT did_numbers_target_type_check,
 ADD CONSTRAINT did_numbers_target_type_check CHECK(target_type IN ('extension','queue','ivr','voicemail','ring_group')),
 DROP CONSTRAINT did_numbers_e164_check,
 ADD CONSTRAINT did_numbers_e164_check CHECK(e164 ~ '^\+[1-9][0-9]{6,14}$' OR
 (e164 ~ '^[0-9]{3,15}$' AND trunk_id IS NOT NULL AND NOT use_as_caller_id));
-- Keep existing globally unique public telephone numbers. Local numbers belong to one trunk.
CREATE UNIQUE INDEX IF NOT EXISTS did_numbers_public_uq ON did_numbers(e164) WHERE left(e164,1)='+';
CREATE UNIQUE INDEX IF NOT EXISTS did_numbers_exact_uq ON did_numbers(trunk_id,e164) WHERE left(e164,1)<>'+';
ALTER TABLE did_numbers DROP CONSTRAINT IF EXISTS did_numbers_e164_key;
