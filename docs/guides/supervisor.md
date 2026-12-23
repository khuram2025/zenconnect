# Supervisor guide

<!-- Generated from services/web-admin/web/src/help/content.ts by npm run help-docs. Edit that file, not this one. -->

For supervisors running the floor: watching queues live, helping agents on calls, approving actions, reviewing quality and running campaigns.

## Contents

1. [Watch queues and agents live](#watch-live)
2. [Follow a live call](#follow-live-call)
3. [Coach an agent during a call](#coach-live-call)
4. [Approve an action an agent asked for](#approve-copilot-action)
5. [Review quality and coach](#review-quality)
6. [Read reports and ask questions](#read-reports)
7. [Run an outbound campaign](#run-campaign)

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
3. "Listen", "Whisper" and "Barge" at the bottom join the call, when your company allows it (see "Coach an agent during a call").

<a id="coach-live-call"></a>
## Coach an agent during a call

1. Open Supervise > Live team. Agents who may need help are at the top, with the reason: an alert from the supervisor AI, very negative words from the customer, or a long call, break or wrap-up.
2. On the agent's row press "Listen" (nobody hears you), "Whisper" (only the agent hears you) or "Barge" (everyone hears you). Your own phone rings; the browser phone answers by itself, on another phone pick up.
3. Press another button to change how you are on the call. The blue bar at the top shows what you are doing.
4. Press "Leave call" or hang up. You are also taken off when the agent leaves the call. While a customer pays by card you hear nothing.

**Done when:** "Who listened" shows your session with the agent, the time and what you did.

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
5. "Write feedback" drafts a message from the moments you pick. Read it, change it and press "Send feedback": nothing is sent before that. The agent can answer.
6. An administrator can switch on "Let the AI look for moments in finished calls". Each moment shows the exact words it is about. Check them yourself: the AI can be wrong, and it never judges feelings or voice.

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

## Pages

- **Overview** (Administration > Overview): The state of the system at a glance: lines, extensions, queues, recent calls and anything that needs attention.
- **Queues** (Routing > Queues): Call queues: who answers, in what order, what callers hear while waiting, service level goals, callbacks and who gets chats and messages.
- **Business hours** (Routing > Business hours): Opening hours, breaks, public holidays and one-off closures, used by IVRs and queues.
- **Team call history** (Contact center > Team call history): Every call with its path, outcome and recording; open a call to hear it and read its transcript and summary.
- **Workforce** (Supervise > Workforce): Plan shifts against the calls you expect, publish them to your agents, see who keeps to them, and answer time off and shift trades.
- **Quality** (Contact center > Quality): Scores for every analysed call, topics and reasons for calling, transcript search and coaching. Agents see their own calls and coaching.
- **Live wallboard** (Contact center > Live wallboard): Queues, agents and AI agents live: waiting callers, service level, sentiment and alerts. Open a call to read its transcript.
- **Live team** (Supervise > Live team): Every agent who is signed in: what they are doing, for how long, why they are away, and which calls are at risk. Join a call to listen, whisper to the agent or barge in.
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
