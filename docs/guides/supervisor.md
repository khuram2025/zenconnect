# Supervisor guide

<!-- Generated from services/web-admin/web/src/help/content.ts by npm run help-docs. Edit that file, not this one. -->

For supervisors running the floor: watching queues live, helping agents on calls, approving actions, reviewing quality, running campaigns and planning shifts.

## Contents

1. [Watch queues and agents live](#watch-live)
2. [Follow a live call](#follow-live-call)
3. [Approve an action an agent asked for](#approve-copilot-action)
4. [Review quality and coach](#review-quality)
5. [Read reports and ask questions](#read-reports)
6. [Run an outbound campaign](#run-campaign)
7. [Plan a week of shifts](#plan-a-week)
8. [See who is off schedule](#follow-adherence)
9. [Answer time off and shift trades](#answer-schedule-requests)

<a id="watch-live"></a>
## Watch queues and agents live

1. Open Contact center > Live wallboard.
2. The top row shows "Waiting now", "Service level", "Answered today", "Resolved by AI agents", "Abandoned" and "Agents available"; red means a goal is missed. Callers who only reached the phone menu are shown apart as "menu only".
3. "All queues", "Voice", "Messaging" and "AI agents" choose what the page counts.
4. "Queues" shows who is waiting, each queue's service level against its goal, and its "AI share". "Customer sentiment · live conversations" lists every conversation in progress, those at risk first.
5. The chart shows today by the hour; the grey columns are the forecast for the hours to come.
6. "Definitions" explains how each number is counted. "Full screen" is for a wall display.
7. A red banner shows for 30 minutes when someone dials an emergency number.
8. "AI alerts" appears when a call needs attention (an angry customer, a risk of escalation, a missed compliance line).

<a id="follow-live-call"></a>
## Follow a live call

1. On the Live wallboard, click the agent's call under "Customer sentiment · live conversations", or the agent's initials under "Agents on shift".
2. The "Live transcript" shows what is being said as it happens.
3. Listening in, speaking to the agent only and joining the call are not available yet.

<a id="approve-copilot-action"></a>
## Approve an action an agent asked for

1. When an agent runs an action that needs approval (for example a refund over the limit), it appears in your approvals card with its fields.
2. Approve it to run it in the agent's name, or refuse it with a note the agent sees.
3. Requests nobody decides expire after two minutes; nothing runs.

<a id="review-quality"></a>
## Review quality and coach

1. Open Contact center > Quality. Every analysed call has a score against your scorecard; low ones are flagged for review.
2. Open a call to see the transcript, the score per question and the evidence; change an answer if the AI got it wrong.
3. "Find calls by what was said" searches transcripts in Arabic and English.
4. On the "Coaching" tab, turn flagged moments into clips and plans for the agent.

<a id="read-reports"></a>
## Read reports and ask questions

1. Open Contact center > Analytics for the overview, queues, agents and all calls; pick the period at the top.
2. Answered means a person or an AI agent took the call. A caller who only reached the phone menu or the closed message is counted apart as "menu only", and answer rates leave those calls out.
3. Days and hours are in the company's time zone: the one set for reports, else the one of its business hours. Without either, the pages use your computer's.
4. Use "Ask AI" (or Call intelligence) to ask a question in plain words, such as "why did abandoned calls go up yesterday?".
5. Open Contact center > Reports for scheduled and exportable reports.

<a id="run-campaign"></a>
## Run an outbound campaign

1. Open Contact center > Campaigns and press "New campaign".
2. Add the numbers ("Choose CSV" or a list from your business system); do-not-call numbers are left out automatically.
3. Choose the "Dialing" mode (preview, progressive or an AI agent), the "Agents", the "Calling hours" and the "Retries".
4. Set the "Caller ID number" and check the "Caller ID and compliance" section, then start. "Pause" and "Stop" are on the campaign.

<a id="plan-a-week"></a>
## Plan a week of shifts

1. Open Supervise > Workforce. On the "Forecast" tab, look at the calls each queue expects and the agents they need. For a holiday or a campaign, press "Change" on that day and enter more or fewer calls in percent.
2. On the "Schedule" tab, press "Templates" once and save your usual shifts with their breaks.
3. Press "Add shifts": pick a template, the days and the agents. Or press "Copy last week" and change what differs. Click a shift to change or delete it.
4. Each day's heading says "Covered", or how many agents are short and when. The chart below the week shows agents planned against agents needed.
5. Press "Publish". Agents see the week on their "My schedule" page only after that; dashed shifts are not published yet.

**Done when:** The button says "Published" and no shift is dashed.

<a id="follow-adherence"></a>
## See who is off schedule

1. Open Supervise > Workforce and the "Adherence" tab. Agents who are off schedule come first, with what they should be doing and what they are doing.
2. "Just off" means within the minutes your company allows. A call never counts against an agent, even when it runs into a break.
3. "By week" gives each agent's share of planned time kept. Click the number under "Off schedule" to see each time.

<a id="answer-schedule-requests"></a>
## Answer time off and shift trades

1. Open Supervise > Workforce and the "Requests" tab; the number on the tab is how many wait for you.
2. Press "Approve" or "Decline". A reason you add is shown to the agent.
3. A shift trade reaches you after a colleague accepted it. Approving moves the shifts at once.
4. "Add time off" is for an agent who called in sick; it is approved right away.

## Pages

- **Overview** (Administration > Overview): The state of the system at a glance: lines, extensions, queues, recent calls and anything that needs attention.
- **Queues** (Routing > Queues): Call queues: who answers, in what order, what callers hear while waiting, service level goals, callbacks and who gets chats and messages.
- **Business hours** (Routing > Business hours): Opening hours, breaks, public holidays and one-off closures, used by IVRs and queues.
- **Team call history** (Contact center > Team call history): Every call with its path, outcome and recording; open a call to hear it and read its transcript and summary.
- **Quality** (Contact center > Quality): Scores for every analysed call, topics and reasons for calling, transcript search and coaching. Agents see their own calls and coaching.
- **Workforce** (Supervise > Workforce): Plan shifts against the calls you expect, publish them to your agents, see who keeps to them, and answer time off and shift trades.
- **Live wallboard** (Contact center > Live wallboard): Queues, agents and AI agents live: waiting callers, service level, sentiment and alerts. Open a call to read its transcript.
- **AI agents** (Contact center > AI agents): The AI agents that answer calls and chats: their instructions, versions, who they hand over to, and their live calls.
- **Knowledge** (AI agents > Knowledge base): The articles and documents AI agents and the agent copilot answer from, in knowledge sets with their own audience.
- **Reports** (Contact center > Reports): Standard and scheduled reports with exports.
- **Analytics** (Contact center > Analytics): Calls, queues, agents and conversations over any period, and Ask AI for questions in plain words.
- **Call intelligence** (Contact center > Call intelligence): Every call with its transcript, AI summary, quality score and customer, and what customers call about: topics, trends, AI-handled calls and questions to your data.
- **Inbox** (Collaborate > Inbox): Chats, WhatsApp, SMS and e-mails from your queues, with AI summaries and drafts.
- **Campaigns** (Contact center > Campaigns): Outbound calling campaigns run by agents or AI agents, with lists, calling hours, retries and results.
- **Team chat** (Collaborate > Team chat): Chats, teams and channels: posts with threads, mentions and Activity, and calls or meetings from any conversation.
- **Phone & people** (Workspace > Phone & people): Your phone: call anyone, your call history, voicemail and the company directory with presence.
- **Meet** (Collaborate > Meet): Video meetings inside ZenConnect: start one, share the link, and join from a phone by dialling in.
