# Sales demo script (Northwind Demo)

A 25-minute walk through the console that follows the sales deck, slide by slide, on a ZenConnect
appliance with the Northwind Demo company (build plan P7-08). It needs no engineer once the appliance is
set up: the presenter only signs in and clicks. Everything shown is invented demo data; every page of
the demo company carries a "Demo data" pill.

Paths below are after the console address, for example `https://<appliance>/northwind/wallboard`.

## Before the demo (10 minutes, the day before)

1. Ask whoever runs the appliance to run `make demo-reset` (about a minute). It moves the six months of
   history up to the present, so "today" and "yesterday" have data. Never reset while someone is presenting.
2. Get the sign-ins from the appliance owner. They are kept on the appliance in
   `deploy/compose/secrets/northwind-logins.txt` (one web password for every Northwind person). Use:
   - a supervisor (extension 2101) for scenes 1, 3-6 and 8-11;
   - an agent (extension 2001, Aisha Rahman) in a second browser window for scene 2.
3. Open both windows, sign in, and check the wallboard shows waiting callers and agents changing state.
   If it does not, the live simulator is off: ask the owner to check `LIVE_SIMULATOR=demo` in `.env`.
4. Close other tabs, set the browser zoom to 100% and the window to at least 1440 pixels wide.

## The demo

| # | Deck slide | Page | Show | Say |
|---|---|---|---|---|
| 1 | Contact center | `/northwind/wallboard` | Queues with waiting callers and service level, agents by state, AI agents' live calls | "This is live: the six queues, 38 agents and four AI agents of a retailer in Dubai." |
| 2 | Agent | `/northwind/agent` (agent window) | The caller card, live transcript, AI assist suggestions and the wrap-up | "The agent sees who is calling and what they want before saying hello; the summary is written for them." |
| 3 | Analytics | `/northwind/analytics` | Last 30 days, then last six months by month: calls, answer rate, service level, AI-handled share | "Six months of calls load in about a second, straight from the appliance." |
| 4 | Insights | `/northwind/intelligence` | Topics and why they change; Ask AI: "How many calls did we abandon yesterday?" | "Ask in plain words; the answer comes with the numbers behind it." |
| 5 | AI agents | `/northwind/ai-agents` | Noor, Sami, Huda and Rayan: instructions, versions, who they hand over to | "AI agents answer first, in Arabic or English, and hand over with a brief when a person is needed." |
| 6 | Knowledge | `/northwind/ai-agents/knowledge` | The 20 English and 8 Arabic articles the AI agents answer from | "They answer only from the company's own articles." |
| 7 | Messaging | `/northwind/inbox` (agent window) | Chat, WhatsApp and e-mail conversations with AI summaries and drafts | "One inbox for every written channel, with the same customer history as calls." |
| 8 | Campaigns | `/northwind/campaigns` | Rayan's "payment_reminders" AI campaign: its list, every attempt and what customers agreed to (paid, promised, handed over) | "AI agents can call out too: here is what Rayan's reminders achieved." Do not press Start: the campaign is paused on purpose |
| 9 | Integrations | `/northwind/integrations` | The order system connection, its actions and the record of every run | "Every action an AI or a person runs in your systems is listed here." |
| 10 | Always on | `/northwind/analytics` | Ask AI: "How many calls were answered outside office hours last month?" (office hours 08:00-22:00, Routing > Business hours) | "After hours nobody waits: the AI agents answer and the morning team sees what happened." |
| 11 | Quality | `/northwind/quality` | Scores for every analysed call, coaching | "Every call is scored, not a sample of two percent." |

Close on the appliance slide: everything shown ran on one server on site, with the company's own data.

## If something goes wrong

- A page is empty for "today": the history ends at the last reset. Pick "last 7 days" and carry on;
  reset the evening before next time.
- The wallboard stands still: switch to Analytics (scene 3) and come back later; tell the owner afterwards.
- Someone asks for a real call: say a live phone line is set up per customer during the pilot. The demo
  appliance has no phone line to the outside world.

## What is not live in the demo (do not promise it as shown)

- Phone calls from a real phone, WhatsApp on a real phone, and e-mail to a real mailbox: the demo has no
  outside phone line or accounts.
- Salesforce, Dynamics 365, Oracle and Power BI: the demo uses a mock order system in their place.
- Spoken Arabic and English on live calls and live translation: the appliance runs offline mock speech
  and AI models until a provider is approved.
- Recordings: recorded calls in the demo point at audio files that do not exist.
- Starting a campaign: Rayan's campaign is paused so the appliance never places these calls; show its
  results, do not start it.

## After the demo

Nothing to clean up. Changes a visitor made (a new queue, a test conversation) disappear at the next
`make demo-reset`.
