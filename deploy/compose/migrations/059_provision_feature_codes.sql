-- Phone rendering reads the effective dial plan inside its tenant transaction.
-- No access to voicemail, conference PINs, status data or other settings.
GRANT SELECT (tenant_id, profile, codes) ON pbx_feature_settings TO zen_provision;
