-- 114: settings history for the settings tables added after 094 (build plan P6-13; services/ops/README.md).
--
-- Migration 094 records every change to a company's settings tables (who, when, before and after) and lets an
-- administrator revert one or move the settings to another appliance. Settings tables added since then were not
-- registered; these are:
--   * ai_budgets (095): AI spending limits per company, AI agent or feature
--   * chn_reminder_settings (105): reminder sending rules and the channel accounts they use
--   * privacy_retention (108): how long each kind of customer record is kept
--   * auth_mfa_policy (111): two-step sign-in required for administrators
--   * auth_sign_in_policy (113): password and session rules
-- Not registered: auth_sso_providers (112). Its client secret is a column the app role may not read, and history
-- and export read whole rows as that role; changes to providers are already in the audit log
-- (security.sso_provider_created / _changed / _deleted), without the secret.
-- Bookkeeping columns (updated_at, updated_by) are ignored by cfg_track_table itself.

SELECT cfg_track_table('ai_budgets', 'AI', 'AI budgets');
SELECT cfg_track_table('chn_reminder_settings', 'Channels', 'Reminders');
SELECT cfg_track_table('privacy_retention', 'Data protection', 'Data retention');
SELECT cfg_track_table('auth_mfa_policy', 'Sign-in', 'Two-step sign-in rule');
SELECT cfg_track_table('auth_sign_in_policy', 'Sign-in', 'Password and session rules');
