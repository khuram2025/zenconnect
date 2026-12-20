# Northwind Demo company

A made-up company for sales demos (build plan task P0-04). It matches the sales deck's mock screens:
Northwind, an electronics and home appliance retailer in the UAE with a contact center in Dubai.
Every person, customer, order and number in it is invented.

```sh
make demo          # first time or after an update: migrations, seed, mock order system
make demo-reset    # back to a clean state (about 2 minutes; must stay under 5)
make demo-status   # row counts
make demo-remove   # delete the company and everything it owns
make test-demo     # tests/demo_test.sh: reset time, data, sign-in, live traffic, order system
```

The presenter's walk-through is [docs/demo/sales-demo-script.md](../../docs/demo/sales-demo-script.md).

On ZCC run them as a member of the docker group, for example `sg docker -c 'make demo'`.

## What it contains

| Part | Detail |
|---|---|
| Company | `Northwind Demo`, short name `northwind`, SIP domain `northwind.demo`, fixed id `4e4f5254-4857-4e44-8000-000000000001`, `tenants.demo = true` (migration 066), time zone Asia/Dubai |
| People | 38 agents (ext 2001-2038, three shifts, two days off a week), 3 supervisors (2101-2103), an admin. One web password for all of them, kept across resets, in `deploy/compose/secrets/northwind-logins.txt` (600, git-ignored) with each person's e-mail and SIP password |
| Queues | Customer support, Sales, Billing, Arabic priority line, Order tracking, VIP desk (8001-8006) with skills `english`, `arabic`, `sales`, `billing`, `vip` |
| AI agents | Noor (reception and order tracking), Sami (billing), Huda (visits), Rayan (outbound payment reminders), in `deploy/compose/voice-agent/agents.json` under the company id |
| Customers | about 6,000 (42% Arabic speakers) with phone and e-mail identities, about 13,000 orders |
| Office hours | "Business hours" schedule (Routing > Business hours): every day 08:00-22:00 Dubai time, 10:00-18:00 on UAE National Day (2-3 December); reports use it for calls answered outside office hours |
| Campaign | Rayan's AI campaign `payment_reminders` (paused, so nothing is dialled): a list "Installments due" with one record per customer Rayan called and one attempt per outbound call in the history (same call ids), with what the customer agreed to |
| Knowledge base | 20 English and 8 Arabic articles (returns, delivery, warranty, installments, ...) |
| History | 182 days up to the minute of the seed: about 210,000 inbound calls plus Rayan's outbound calls, queue legs, offers, agent states, AI sessions (containment rising from about 56% to 71%), QA evaluations, and summaries and call insights for the last 60 days (with three topic stories for Call intelligence: delivery delays rising over two weeks, an account access spike in the last three days, invoice copy calls falling after self-service invoices; Trade-in and Bulk quote marked as opportunities); every one of those conversations scored with the Northwind service standard scorecard within minutes, about 3% reviewed by a team lead (QA outside that window stays a 7% sample); for the last 14 days (`NORTHWIND_TRANSCRIPT_DAYS`) every answered call also has its transcript, in English or Arabic with a translation, and the AI agents' conversations are stored with their own summary and a score on the "AI agent conversation" scorecard, so Call intelligence opens a full record for any recent call; about 38,000 chat, WhatsApp and e-mail conversations |
| Live traffic | with `LIVE_SIMULATOR=demo` (the compose default) the wallboard and agent desktop of a demo company run simulated calls in its own queues; other companies follow the real phone system |
| Order system | `demo-orders` (compose profile `demo`, `deploy/demo/orders/server.py`): orders, customers, caller lookup and tickets, connected to integrations as the webhook connection "Northwind order system (demo)" |

The console shows a "Demo data" pill next to the company name on every page of a demo company and
on no other company.

## How the history is made

`northwind.py` runs a small simulation for each day: calls arrive by hour and weekday (with growth
over the six months and a sale week), some go to an AI agent first, the rest and the AI handovers
wait in a queue for an agent who is on shift, speaks the caller's language and is not on a break;
callers give up after their own patience. Agent states, waits, service level and abandonment
therefore agree across every report. The same `--seed` gives the same company; only "now" moves.
The load is one transaction of COPY statements, so a failed reset leaves the previous data in place.

Not seeded yet: recordings (there are no audio files; recorded calls point at paths that do not
exist), SIP registration of the extensions on the phone system.
