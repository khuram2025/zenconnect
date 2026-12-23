#!/usr/bin/env bash
# CI hook for services/web-admin (see ci/README.md): typecheck, tests, build.
# The database suites need a PostgreSQL superuser; this script starts a throw-away local
# cluster when PostgreSQL server binaries are available (GitHub's ubuntu-24.04 has 16),
# so RLS and auth tests run in CI without secrets or outside services.
set -euo pipefail
cd "$(dirname "$0")"

npm ci --no-audit --no-fund
npm run typecheck

pgbin=$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1 || true)
if [ -z "${TEST_PG_ADMIN_URL:-}" ] && [ -n "$pgbin" ] && [ -x "$pgbin/initdb" ]; then
  tmp=$(mktemp -d)
  run() { if [ "$(id -u)" -eq 0 ]; then su postgres -s /bin/bash -c "$*"; else bash -c "$*"; fi; }
  [ "$(id -u)" -eq 0 ] && chown postgres "$tmp"
  run "$pgbin/initdb -D $tmp/data -U ci_admin --auth=trust >/dev/null"
  run "$pgbin/pg_ctl -D $tmp/data -o '-p 55432 -k $tmp -c listen_addresses=' -l $tmp/pg.log -w start >/dev/null"
  trap 'run "$pgbin/pg_ctl -D $tmp/data -m immediate stop >/dev/null" || true; rm -rf "$tmp"' EXIT
  export TEST_PG_ADMIN_URL="postgres://ci_admin@localhost:55432/postgres?host=$tmp"
  export TEST_PGHOST="$tmp"
  echo "started PostgreSQL from $pgbin for the database tests"
else
  [ -n "${TEST_PG_ADMIN_URL:-}" ] || echo "::warning::no PostgreSQL server binaries; database tests are skipped"
fi

npm test
npm run build

# Design system (P0-02): the /design-system gallery must pass axe (WCAG 2.1 AA) in light and dark at
# 320, 768 and 1440 px and not drift from the screenshots in e2e/visual. All fonts are bundled, but
# font smoothing on runners still differs from the machine that took the baselines by up to ~3.5% of
# pixels at 320 px; a real layout change (a line that wraps, a section that moves) changes 8% or more.
# Hence 5% (DS_MAX_DIFF). Failing screenshots are uploaded as the job's "screens-..." artifact.
if [ "${CI:-}" = "true" ] && [ -z "${PLAYWRIGHT_BROWSERS_PATH:-}" ]; then
  npx playwright install --with-deps chromium
fi
MAX_DIFF=${DS_MAX_DIFF:-0.05} OUT=${DS_OUT:-e2e/visual/.actual} npx tsx e2e/design-system.e2e.ts

# Console menu (P0-03): the admin's menu matches the deck's mock, agents see only their pages and get
# the access notice on supervisor URLs, search and breadcrumb, axe on the AI agents page. Stubbed API.
npx tsx e2e/navigation.e2e.ts
node scripts/test-roles.mjs

# AI agents page on the registry (P2-03): create, publish rules, save, publish, rollback, archive,
# supervisor read-only, axe on page and agent dialog. In-memory registry stand-in.
npx tsx e2e/ai-agents.e2e.ts

# Test call from the AI agents page (P2-04): start, typed turns, tool steps with decisions and dry runs,
# stage timings, approval, end with the recorded transfer, supervisor, axe. Stubbed voice agent.
npx tsx e2e/test-call.e2e.ts

# AI handover brief on the agent desktop (P2-06): brief while ringing (who, why, verified, mood, summary,
# what the AI did), wait counted from the handover, brief after answering, late brief via the slim stream
# event, the stream never carries the brief, axe. Stubbed live stream.
npx tsx e2e/handover-brief.e2e.ts

# Live wallboard (P1-04, P1-10; the deck's supervisor screen): tiles, queues with AI share, hourly chart with
# forecast, live conversations by mood, agents on shift, the four views, AI alerts, definitions, full screen,
# target banner and flags with live clear, the page without its board, approvals, axe. Stubbed stream and board.
npx tsx e2e/wallboard.e2e.ts

# Predictive routing on the queue dialog: settings, each state in words, hidden for ring-all.
npx tsx e2e/predictive-routing.e2e.ts

# Live team, listen / whisper / barge, away reasons (ADR 0060): the company's rule, the settings, one-click coaching, who
# listened, the agent's notice and the reason menu, axe light and dark at three widths.
npx tsx e2e/live-team.e2e.ts

# The console in Arabic: switching under Account, direction, menu side, kept after a reload, no sideways scroll.
npx tsx e2e/arabic.e2e.ts

# Audit log (P3-05): chain card, Check now (pass and fail), AI action rows, search/category/date filters
# and the export link, axe. Stubbed API.
npx tsx e2e/audit.e2e.ts

# AI permissions tab (P3-03): shipped policy per action, add rules with a server field error, save, clear,
# export link, supervisor read-only, axe. In-memory ai-gateway stand-in.
npx tsx e2e/ai-permissions.e2e.ts

# Integrations overview (P3-11): tiles, a card per system with 12-hour activity, a system that breaks turns
# red on the next poll, AI action feed, actions per hour, header buttons, supervisor view, axe. Stub API.
npx tsx e2e/integrations-overview.e2e.ts

# Integrations platform screens (P3-10, P3-13, P3-14): courier action from its template with test, allowed
# addresses, changes waiting for a system, API keys shown once and revoked, webhooks with delivery
# statistics and signing secret, supervisor view, axe light/dark at 320/768/1440. Stubbed services.
npx tsx e2e/integrations-platform.e2e.ts

# An AI tool signs in with OAuth (ADR 0175): the real server on the throw-away database, with a stand-in AI tool. From
# the first refusal over sign-in and approval to the first answer, cancelling, refusals, ending it, axe.
npx tsx e2e/connect-ai-tool.e2e.ts

# Customer satisfaction (P1-03) in Analytics > Conversations: score tiles, scores given, by channel, agent,
# AI agent and queue, the batch's dimensions, the empty-period hint, axe. Stubbed reporting.
npx tsx e2e/analytics-satisfaction.e2e.ts
npx tsx e2e/customer-card.e2e.ts
npx tsx e2e/wrap-up.e2e.ts

# The other browser tests that the acceptance journeys name (P7-01; tests/journeys_test.sh --lint checks that they run here).
npx tsx e2e/live-translation.e2e.ts
npx tsx e2e/payment.e2e.ts
npx tsx e2e/reminders.e2e.ts

# Call alerts of the installed phone app: a new call rings although an old notice is still there, a late push does not
# replace the call that rings now, and the alert goes away when the call ends. A made-up clock and notification tray.
node --test scripts/test-phone-sw.cjs

# Copilot actions (P2-11): proposals in AI assist, Review and run prefilled, Customer agreed for changes, Run an
# action with field checks, refusals with their reason, result chips in the transcript, live proposals, axe.
npx tsx e2e/copilot-actions.e2e.ts
# Copilot suggested reply (P2-09): shown once at every width, right-to-left, use, rephrase, feedback, axe.
npx tsx e2e/copilot-reply.e2e.ts
npx tsx e2e/coaching.e2e.ts

# Workforce management (ADR 0163): week schedule with templates, copy and publish, plan against need, forecast with a
# changed day, adherence now and by week, requests, rules; the agent's own week, time off and trades; company time
# zone, axe light/dark at 320/768/1440. In-memory schedule.
npx tsx e2e/workforce.e2e.ts

# Inbox with AI agents (P4-03/04/05/07): header numbers, tabs and chips, AI pill, tool chips, what the AI used and
# did with audit links, step-in typing pauses within 1 s, take over, live stream row within 1 s, draft edit and
# send, axe. Stubbed channels.
npx tsx e2e/inbox.e2e.ts

# Call intelligence (P2-15): menu item, five tiles, topic signals, mood chart, scorecard per agent with
# coaching, language and period filters reach the API, CSV export, axe. Stubbed conv-intel.
npx tsx e2e/call-intelligence.e2e.ts
# Call intelligence calls and call record: tiles that filter, search and filters kept in the address, paging,
# the record (player and transcript replay on one clock, evidence jumps, AI and person parts, customer,
# journey, download), 403 and 404 states, axe on both. Stubbed API.
npx tsx e2e/call-intelligence-calls.e2e.ts
# Ask your contact center (P2-16): why answers with sources that open (topics, conversations, query), the
# prefilled follow-up campaign, what answers from the reports in Analytics > Ask AI, refusals, axe.
npx tsx e2e/ask.e2e.ts

# Knowledge base (P2-08): link from AI agents, documents table, file upload as a draft (raw body), cited
# sections, publish, web page and written article, delete, knowledge set for one AI agent, search as an
# AI agent, supervisor read-only, axe on page, dialogs and tabs. In-memory conv-intel stand-in.
npx tsx e2e/knowledge.e2e.ts
# System page (P6-03/04/09/13): status tiles and services, alerts with acknowledge, channels with a server
# field error, messages written but not sent, logs search, backups and restore drill, licence in grace
# (calls never stopped), settings history with revert, export and byte-exact import check/apply, axe.
# Stubbed ops service.
npx tsx e2e/system.e2e.ts

# Campaigns page (P4-13): five tiles, campaign table with Active/Scheduled/Finished, selected campaign's
# funnel, calls per hour with the Now marker and pacing, calling hours from the pack, launch of an AI agent
# campaign in three steps with the start warning acknowledged, supervisor without launch, axe. Stubbed dialer.
npx tsx e2e/campaigns.e2e.ts

# AI platform (P2-02, P2-18, P2-19): five-step agent builder (no queue = no publish), evaluation cases,
# runs and the publish block, usage and daily budgets with the CSV link, axe light/dark at 320/768/1440.
npx tsx e2e/ai-platform.e2e.ts

# Two-step sign-in and the access report (P6-05): code step with tries left and the new token, recovery-code
# switch, lock back to the password, set-up while signing in (QR code, key, recovery codes), Account card,
# Sign-in and access page (rule, reset, who can do what), axe light/dark at 320/768/1440. Stubbed API.
npx tsx e2e/two-step.e2e.ts

# Admin-set sign-in passwords on the Users page: typed on Add user and Set password (row menu and the person's
# page), generated and shown once with the e-mail and extension, the company rule's refusal on the field, axe
# light/dark at 320/768/1440. Stubbed API.
npx tsx e2e/users-password.e2e.ts

# Move from another phone system (ADR 0173): made-up 3CX files read by the real readers, the preview, a number that
# clashes, creating, first passwords shown once and the move-over checklist, axe light/dark at 320/768/1440. Stubbed API.
npx tsx e2e/move-over.e2e.ts

# Voicemail as text (migration 156): a line in the list and the whole text with the message, Arabic right to left,
# the phone app's Voicemail tab with the recording fetched by the phone's own session, the company switch. Stubbed API.
npx tsx e2e/voicemail-text.e2e.ts

# Browser end-to-end tests (real app + Chromium with fake cameras); they need the database above.
if [ -n "${TEST_PG_ADMIN_URL:-}" ]; then
  if [ "${CI:-}" = "true" ] && [ -z "${PLAYWRIGHT_BROWSERS_PATH:-}" ]; then
    npx playwright install --with-deps chromium
  fi
  # one-to-one calls switching to video, browser to browser through a tiny SIP relay
  npx tsx e2e/video-call.e2e.ts
  # several calls at once: call waiting, a page refresh during calls, transfer after asking, conference audio, park
  npx tsx e2e/multi-call.e2e.ts
  # Team page, Teams-style (chats, teams and channels, threaded posts, Activity) against the real collab service,
  # built from services/collab; axe light/dark at 320/768/1440
  if command -v go >/dev/null; then
    npx tsx e2e/team.e2e.ts
  else
    echo "::warning::no Go toolchain; skipping the Team page end-to-end test (needs the collab service)"
  fi
  # screen recording: consent, a real capture during a call, nothing kept of a payment, playback with the sound, against
  # the real recordings service and NATS
  if command -v go >/dev/null && command -v xvfb-run >/dev/null; then
    xvfb-run -a -s "-screen 0 1440x900x24" npx tsx e2e/screen-recording.e2e.ts
  else
    echo "::warning::no Go toolchain or Xvfb; skipping the screen recording end-to-end test"
  fi
  # meetings against a real LiveKit server (Docker), when Docker is there
  if command -v docker >/dev/null && docker info >/dev/null 2>&1; then
    npx tsx e2e/meet.e2e.ts
  else
    echo "::warning::no Docker; skipping the meetings end-to-end test (needs a LiveKit server)"
  fi
fi
