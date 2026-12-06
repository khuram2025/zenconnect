-- 036: what the phone system reads for per-extension call handling (023-025).
-- Owners: web-admin and collab write; pbx-provisioner reads at each render: the subscriber id that
-- extension_settings, voicemail_greetings and web_users.sip_subscriber_id point at, and the
-- team-chat status columns (seed for pbx-control, which then follows
-- zc.<tid>.collab.presence.changed). Rules in services/web-admin/docs/user-settings.md.
-- Applied by deploy/compose/migrate.sh inside a transaction. Depends on 008, 017 and 023.

GRANT SELECT (id) ON sip_subscribers TO zen_pbx_provisioner;
CREATE POLICY pbx_provisioner_read ON collab_profiles FOR SELECT TO zen_pbx_provisioner USING (true);
GRANT SELECT (tenant_id, user_id, status, status_until) ON collab_profiles TO zen_pbx_provisioner;
