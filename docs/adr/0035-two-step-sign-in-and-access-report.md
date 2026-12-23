# ADR 0035: Two-step sign-in for local accounts, and the access report

- Status: Accepted for the build (build plan task P6-05, first and second parts). SAML, directory sync and
  queue-scoped roles are later parts of P6-05.
- Date: 2026-12-16
- Owner: `services/web-admin` (sign-in, console), migrations `111_mfa.sql` and `112_sso.sql`
- Builds on: ADR 0003 (service contracts), ADR 0027 (audit log), ADR 0028 (public API keys)

## Context

P6-05's "done when" includes "A second factor is enforced for administrators" and "An access report lists who
can do what". The console signs people in with a password (Argon2id) and keeps a server-side session (Valkey,
cookie for browsers, bearer token for the native apps). An appliance runs on a closed network, so the second
factor must work with no outside service: no SMS, no e-mail, no push provider.

## Decision

### 1. Authenticator-app codes (TOTP) and recovery codes

- RFC 6238 TOTP: HMAC-SHA1, 6 digits, 30-second steps, one step either way accepted. This is what every common
  authenticator app (Microsoft, Google, 1Password and others) reads from an `otpauth://` link or QR code.
  The console draws the QR code itself (`web/src/lib/qr.ts`), so the secret never leaves the appliance.
- Each code works once: `auth_mfa.last_step` keeps the newest step used and `auth_mfa_take_step` refuses any step
  that is not newer (no replay of a code seen over someone's shoulder).
- Ten recovery codes (10 characters from an alphabet without look-alikes) are shown once and stored only as
  SHA-256 hashes; each works once. New ones need a current code.

### 2. Where the secret lives

`auth_mfa` (one row per person) has FORCE RLS. Its `secret` column is granted to nobody but `zen_definer`, the
owner of the `auth_mfa_*` functions; the app role may read only whether a person in its own company has it on.
web-admin computes and checks codes. With `MFA_ENCRYPTION_KEY` (32 bytes, base64 or hex, in
`deploy/compose/secrets/web-admin.env`) secrets are also sealed with AES-256-GCM (`enc1:` prefix). The key is
optional because losing it locks out every enrolled person; without it the database's own access rules protect
the secret.

### 3. Signing in

1. Password as before. A person without the second step gets a session (unchanged).
2. A person with it gets `{ok: false, mfa: "verify", mfa_token}` instead of a session. The token is a pending
   session (same store, 5-minute lifetime) that signs nobody in: the request hook ignores it.
3. `POST /auth/login/mfa` with the token and a code (or a recovery code) creates the real session. A wrong code
   replaces the token and counts; after 5 wrong codes the person starts again with the password. Each wrong code
   is audited (`auth.mfa_failed`). Password attempts stay at 10 a minute per address, so guesses are bounded by
   both limits.
4. The native apps have no pending step: they send `code` (or `recovery_code`) with the password to
   `/auth/token` and get `mfa_required` or `mfa_setup_required` otherwise.

`last_login_at` is now recorded when the session is created, not when the password is accepted.

### 4. Who must use it

- A company setting, `auth_mfa_policy.require_for_admins` (default off), on the "Sign-in and access" page under
  the Audit log. When on, a company administrator without it gets `mfa: "setup"` at sign-in and sets it up as
  part of signing in (QR code, first code, recovery codes); a native app gets `mfa_setup_required` until then.
  People already signed in keep their session until it ends.
- Platform (system) administrators follow the appliance setting `MFA_REQUIRE_PLATFORM_ADMIN=1` (default off).
- Anyone may turn it on for themselves under Account. Turning it off needs the password and a code, and is
  refused while it is required for that person.
- A company administrator (or a platform admin) can reset someone's second step when they lose their phone
  (`auth.mfa_reset` in the audit log). If it is required for them they set it up again at their next sign-in.

The default is off so existing installs, scripts and the phase tests keep signing in unchanged; turning it on is
the customer's choice on the page.

### 5. The access report

`GET /tenants/{tid}/access-report` (and `.csv`) lists, per person: roles, status, two-step sign-in, last sign-in,
extension, queues they answer and supervise, recording playback and deletion rights, and the console capabilities
their roles give; then the company's API keys and their scopes. Each request is audited
(`security.access_report`).

The capabilities come from one table in `routes/access.ts`, each with a probe request that needs exactly that
capability. `server/test/access.test.ts` calls every probe as every role and fails when the table and the routes
disagree, so the report cannot drift from what the system really allows.

### 6. Single sign-on over OpenID Connect (migration 112)

Microsoft Entra ID, Okta, Google Workspace and Keycloak all speak OpenID Connect, so one implementation covers
them; SAML is left for a customer that has only SAML.

- A company administrator adds a provider on "Sign-in and access": issuer, client ID, client secret, the groups
  claim, group-to-role rules, roles for people in none of the groups (none = they cannot sign in), whether a first
  sign-in adds the person (only for listed e-mail domains). The client secret is write-only for the app role
  (column grant); `auth_sso_client_secret()` (zen_definer) hands it to web-admin at sign-in only.
- Sign-in: `GET /auth/sso/{id}/start` redirects to the provider with `state`, `nonce` and PKCE (S256). The pending
  sign-in is a session that signs nobody in, and `state` is also set in a short `SameSite=Lax` cookie on
  `/api/v1/auth/sso`, so the answer must come back to the browser that started it (no login CSRF).
  `GET /auth/sso/callback` exchanges the code with the secret and checks the ID token: signature against the
  provider's JWKS, issuer, audience, expiry (60 s tolerance), nonce. Discovery's issuer must equal the
  configured one.
- `auth_sso_sign_in()` finds the person by (provider, subject), else by e-mail in the same company (then links),
  else adds them when allowed. Roles follow the groups at every sign-in (changes audited as
  `auth.sso_roles_changed`). Refusals (no role, disabled, no account, domain, e-mail of another company, bad
  token) are audited as `auth.sso_refused` and send the browser to the sign-in page with a reason.
- The provider's own sign-in (with its own second factor and conditional access) replaces the password, so
  ZenConnect's two-step sign-in applies to password sign-ins only. People added by sign-on get a random password
  nobody knows; they cannot use the password form.
- The session cookie stays `SameSite=Strict`; the callback answers with a small same-site page that moves on,
  because a redirect that started on the provider's site would not send a Strict cookie.
- Tested against a mock provider (`services/web-admin/scripts/mock-idp.mjs`): wrong audience, issuer, nonce,
  signature and expiry are refused. Entra ID itself needs the customer's tenant (outside).
- Limits: Entra ID sends at most 200 groups in the token (beyond that it sends a link to Graph, which is not
  followed); use app roles or group filtering in the app registration. An `http://` issuer is allowed for labs
  and is flagged "not encrypted" on the page.

### 7. Password and session rules (migration 113)

- `auth_sign_in_policy`, one row per company, set on the Sign-in and access page: shortest password (5-64),
  a mix of character kinds (three of four), refusing easy guesses (a short built-in list of the most leaked
  passwords and product words, runs such as `abcd`/`1234`, a repeated character, and the person's e-mail, name
  or the company's name), how many earlier passwords are refused (0-24), lock after N wrong passwords in a row
  (0 = never, else 3-50) for M minutes, console idle lifetime and longest console session. Every default is the
  behaviour before the rules existed, so turning them on is the administrator's choice. No forced periodic
  change: NIST SP 800-63B advises against it, so the rules do not offer it.
- The password text is checked in web-admin and never reaches the database. Earlier hashes are kept by a trigger
  on `web_users` (whatever path changed the password: the person, an administrator, a script) in
  `auth_password_history`, which the app role cannot read; `auth_password_hashes()` hands web-admin the current
  and recent hashes for the reuse check (Argon2id verify of each, at most 24).
- Lock: `auth_record_password_failure()` counts wrong passwords for a known account and sets `locked_until` at
  the limit (audited `auth.account_locked`). A finished sign-in or a new password clears the count. While locked,
  only the right password learns that (423 `account_locked` with the minutes left); a wrong one gets the usual
  401, so a stranger learns nothing new. The lock is a denial-of-service lever for someone who knows an e-mail,
  which is why it is off by default, time-limited, and an administrator can unlock (Users or the rules card).
  Single sign-on is not locked here; the provider has its own rules.
- Sessions: each session records the person's `session_epoch` when it starts; the request hook signs out any
  session whose number is lower than the person's current one. A password change raises it (trigger), as do
  "Sign out everywhere else" on Account (the asking device gets a fresh session or token) and "Sign out
  everywhere" for a person in Users. A counter rather than a time, so web-admin's and the database's clocks need
  not agree. Idle lifetime becomes the session's sliding TTL in the session store; the longest session is checked
  by the hook against the session's start, for console sessions only, so the phone and desktop apps keep
  ringing (their own idle lifetime, CLIENT_TOKEN_TTL_DAYS, still applies). Both apply to sessions started after
  the change.
- Platform admins follow the defaults (no company); generated passwords (new people, resets, CSV import) are made
  long and mixed enough for the company's rules.

### 8. Supervisors scoped by queue (migration 115)

- `access_policy.supervisors_see`, one row per company: `company` (default, the behaviour before) or
  `own_queues`. With `own_queues`, a person who is a supervisor and not an administrator sees only the queues
  that list their extension as a supervisor (`acd_queues.supervisor_extensions`, migration 052), the agents who
  answer those queues, and their calls. Platform admins and administrators are never limited.
- One definition: `access_supervisor_scope(user)` returns the queue ids and agent extensions (plus the
  supervisor's own), so every caller agrees on what "their queues" means. A supervisor with no queue sees only
  their own calls; the settings card warns about that.
- Cut down in web-admin: the live snapshot and stream (calls, agents, queues and alerts; events about other calls
  are not forwarded; a stream started before a change keeps its scope until reloaded), call details and listening
  in (404 outside the scope), team call history and its totals, the call list and the start page's figures and
  latest calls, and recording playback. Call costs, usage, quotas, blocks and call alerts are cut down to the
  extensions in the scope: company and department totals are left out.
- Fail closed where a service cannot cut its answers down yet: conversation
  intelligence (call intelligence and quality reviews), the recordings service and the messaging channels get a
  token without the supervisor role for a limited supervisor, and web-admin refuses coaching and "Ask" for them.
  Restoring those per queue (queue claims in the service tokens) is the next step.
- The access report shows each person's scope ("sees"), and the rule change is audited
  (`security.access_policy_changed`) and kept in the settings history.

### 9. Quality reviewer, integration administrator and auditor (migration 116)

- Three more company roles, so narrow jobs need not be given an administrator's or supervisor's reach. The
  database check on `web_users.roles` and on single sign-on default roles allows them; group-to-role maps can
  name them.
- `quality`: team call history and its totals, recording playback of any call, coaching, and in conversation
  intelligence the reviews, scorecards, quality and insight reports (`qa` routes); in the recordings service
  the list, history and integrity check. Nothing live (wallboard, listening in, approvals), no settings, no
  pause/resume of a live recording, no reports from the reporting service.
- `integration_admin`: API keys in web-admin and every route of the integrations service (connections, custom
  actions, outbound allow list, write queue, webhooks). Nothing else to change.
- `auditor`: read only. The audit log and its integrity status, sign-in and access settings (two-step rule,
  password and session rules, single sign-on providers without secrets, who supervisors see), the access report
  and CSV (each reading is itself audited), the people list, customer-data requests and retention, and in the
  ops service the settings history and export. Every write refuses them (403), and the console shows the
  Sign-in and access page read-only.
- The access report gains `security_review`, `quality_reviews` and `integrations`. Capabilities another service
  decides carry `service` (where the role list lives) instead of a probe; `access.test.ts` requires one or
  the other.
- The console menu (layout/AppShell.tsx) decides which pages a role reaches; until it lists the new roles the
  pages answer "not allowed" for them although the API works. The change is a small patch for the menu's owner.

### 10. Reports for supervisors limited to their own queues

- Reporting no longer gets a token without the supervisor role for a limited supervisor. It asks the database
  itself (`access_supervisor_scope`, as `zen_app`) on each request from a supervisor who is not an
  administrator, and when the company rule is `own_queues` it adds one predicate to every report source: a row
  counts when it went through one of their queues or was handled by one of their agents' extensions (the same
  rule as the wallboard and team call history). Sources and their columns: queue legs, offers, calls, wrap-ups
  and QA by queue id or extension, agent states by extension, surveys by queue or agent id.
- Sources that cannot be tied to a queue or agent (conversations, AI agent figures) refuse the query (422,
  "not available to supervisors limited to their own queues") instead of showing company totals.
- Refused for them: creating, changing or running scheduled reports (403), and the forecast without a queue
  (403); a queue outside their scope answers 422 like an unknown queue. The list of queues and agents in the
  report builder holds only theirs. Report runs and exports are their own only (others' runs answer 404).
- Ask: section 17 (coaching: section 12; recordings: section 15; messaging: section 16).

### 11. Call intelligence for supervisors limited to their own queues

- Conversation intelligence, like reporting, reads `access_supervisor_scope` itself for a supervisor who is not
  an administrator, and web-admin no longer strips the supervisor role from its tokens.
- Cut down to their queues or their agents' extensions: the conversation list and each conversation (transcript,
  summary, wrap-up, actions, suggestions, detected chips; 404 outside), transcript search, evaluations (list,
  each one, reviews, disputes and resolutions), agent scores, and copilot approvals (only their agents'
  requests; deciding another's answers 404). A filter by an agent outside their scope returns nothing.
- Refused (403): company-wide insights (overview, topics, mood, topic signals, a topic's conversations and
  audience), quality coverage, AI agent scores, agreement, scorecard calibration, managed topics and "why"
  questions. Scorecards themselves (the company's forms) stay readable.

### 12. Coaching for supervisors limited to their own queues

- web-admin's coaching routes no longer refuse a limited supervisor; they coach their team. A moment or clip is
  theirs when its call went through one of their queues or was handled by one of their agents' extensions
  (call intelligence's or the call record's queue and extension), or when they made the clip; a plan is theirs
  when its agent is one of their agents or they made it.
- People to coach or share with are their agents (and themselves). A clip of another queue's call or a plan
  for someone outside the team is refused (422); another team's moments, clips and plans answer 404.

### 13. Directory sync (SCIM 2.0, migration 117)

- A company's directory (Microsoft Entra ID, Okta, any SCIM 2.0 client) adds, changes and disables people at
  `/api/public/scim/v2` (Users, Groups, ServiceProviderConfig, ResourceTypes, Schemas). It authenticates with an
  API key (migration 085) holding `directory:write`, so keys keep one place to be made, limited and revoked.
  Errors are SCIM errors (`application/scim+json`, `scimType`). Filters: `attr eq "value"` only; no bulk, sort or
  ETags. Entra ID's capitalised ops and "True"/"False" strings are accepted.
- People: the e-mail is the work e-mail or `userName`; names from `displayName`/`name`. New people get the default
  roles and an unusable password (they sign in through single sign-on, section 6). `active=false` disables and signs
  out everywhere (`session_epoch`); `DELETE` disables and ends the directory's hold on them (nobody is erased, so
  the audit trail stays whole). Someone who already exists with that e-mail is matched by the `userName` filter
  and taken over at the directory's first change (`directory.user_taken_over`); people it never touched are not
  in its plain list. An e-mail another company uses is a 409 `uniqueness`.
- Groups and members are kept as the directory sends them (`dir_groups`, `dir_group_members`). With the company's
  rule "groups set roles" (`dir_settings.manage_roles`, default off), every managed person's roles are the roles of
  the rules whose group matches one of their groups by name (case-insensitive) or by the directory's id for it,
  else the default roles; they are worked out again when a group or its members change, and for everyone when an
  administrator saves the rules. The company's last enabled administrator is never demoted, disabled or removed
  by the directory (`directory.roles_kept`, 409).
- Every change is in the audit log with the API key's id (`directory.*`, no person as actor); the rules are in the
  settings history. Directory sync settings: Sign-in and access > "Directory sync" (read-only for auditors).

### 14. Single sign-on over SAML 2.0 (migration 118)

- A sign-on provider now has a protocol: `oidc` (section 6) or `saml`. For SAML the administrator enters the
  provider's entity ID (`issuer`, may be a URN), its sign-in address (`saml_sso_url`, HTTP-Redirect binding), its
  signing certificate or public key (`saml_certificate`, PEM; public, so the app role may read it) and
  ZenConnect's entity ID at the provider (`client_id`, suggested as `<console>/api/v1/auth/sso/saml`). Groups come
  from an attribute (`groups_claim`, Entra ID's groups claim address by default). The protocol is fixed once a
  provider is added. ZenConnect's metadata for the provider is at `GET /auth/sso/{id}/metadata`.
- Sign-in: `/auth/sso/{id}/start` sends an unsigned AuthnRequest with the pending sign-in as RelayState and sets
  the zc_sso cookie. The provider posts the answer from its own site to `POST /auth/sso/saml/acs` (the only
  console route that takes a form post without the CSRF header; the Lax cookie is not sent on that cross-site
  POST). There @node-saml/node-saml (MIT) checks the answer: the assertion must be signed by the stored key (a
  signed outer response alone is refused), its Issuer is the provider's, its Audience is ZenConnect's entity ID,
  its time conditions hold (one minute of skew), and it answers this sign-in's AuthnRequest (InResponseTo, both
  on the response and the subject; unsolicited, IdP-started answers are refused). The pending sign-in is taken in
  one step (Valkey GETDEL), so an answer posted twice is refused. The checked person is kept for two minutes and a
  same-site page moves the browser to `GET /auth/sso/saml/finish`, which signs in only when the browser's zc_sso
  cookie is the one that started (login CSRF). Then everything is as for OpenID Connect: the NameID is the
  subject, the e-mail is the NameID when it is an address or else the e-mail attribute, roles come from groups
  through `auth_sso_sign_in`.
- Not done: signed or encrypted AuthnRequests and encrypted assertions (needs a service-provider key to manage),
  single logout, and IdP-started sign-in. Entra ID's acceptance needs the customer's tenant (external); the tests
  use a mock provider shaped like Entra ID (`scripts/mock-saml-idp.mjs`, phase6l).

### 15. Recordings for supervisors limited to their own queues

- The recordings service reads `access_supervisor_scope` for the token's user on each request (as reporting and
  call intelligence do), so web-admin now gives it the supervisor role for a limited supervisor. Such a supervisor
  lists, opens, reads the history of and verifies only recordings made through a queue they supervise or with one
  of its agents' extensions (or their own) on the call; others answer 404, and filters narrow inside the scope.
  Live recording controls (pause, resume, stop) work only on live calls of those queues and agents. Quality
  reviewers and administrators are not limited; a person with both the supervisor and quality roles is limited
  like any supervisor while the company rule is "only the queues they supervise".

### 16. The messaging inbox for supervisors limited to their own queues

- The channels service reads `access_supervisor_scope` for the token's user on each request and turns the
  extensions into web users (their extension's person). A limited supervisor acts as a supervisor only on
  conversations through a queue they supervise, or assigned or offered to one of its agents (or themselves): the
  conversation list, the inbox and its figures hold only those, others answer 404 (403 for an action), and taking
  over from the AI, closing and transferring work as before inside the scope. A customer's history through
  `customer_id` is shown as for agents. The live inbox stream gives them refresh hints only (an event does not say
  its queue). Lists that are company-wide and tied to no queue (surveys, reminders) and customer merges answer
  403. With this, web-admin drops the supervisor role for no service (`UNSCOPED_SERVICES` is empty).

### 17. Ask for supervisors limited to their own queues

- "What" questions go to reporting with the person's token, so the query (by the built-in rules or the model) runs
  through the scoped engine like any report (section 10), and the model is offered only their queues and agents
  (the known values for AI agents, scorecards, intents and languages stay company-wide labels). The answer carries
  `scope: "own_queues"`. "Why" questions read every queue's conversations (conv-intel's company-wide reasons), so
  web-admin answers them with a refusal that says so, without calling a service. With this, nothing a supervisor
  may use is refused outright for being limited, except the company-wide lists named in sections 10, 11 and 16.

## Consequences

- No outside service, no new dependency (Node's crypto; the QR encoder is about 200 lines in the console).
- Losing both the phone and the recovery codes needs an administrator's reset; losing the only administrator's
  phone and codes needs a platform admin (or, on an appliance, the operations runbook).
- Not in this part: a list of one's sessions by device (section 7 ends them all instead). Microsoft Entra ID needs
  the customer's tenant, so its acceptance (OIDC section 6, SAML section 14) is external.
