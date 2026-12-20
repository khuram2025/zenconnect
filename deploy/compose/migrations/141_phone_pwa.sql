-- Browser phones use the existing per-device session and revocation records.
ALTER TABLE mobile_devices DROP CONSTRAINT mobile_devices_platform_check,
  ADD CONSTRAINT mobile_devices_platform_check CHECK (platform IN ('android', 'ios', 'web'));
