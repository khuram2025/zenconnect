# Administrator guide

<!-- Generated from services/web-admin/web/src/help/content.ts by npm run help-docs. Edit that file, not this one. -->

For company admins setting up ZenConnect. These are the ten most common tasks in the order a new system needs them, plus messaging, customer data and sign-in security. Each one is done in the console; nothing needs the command line.

## Contents

1. [Follow the getting started checklist](#follow-getting-started)
2. [Move from 3CX or Genesys](#move-from-another-system)
3. [Add a person who can sign in and take calls](#add-a-user)
4. [Connect a phone line from your carrier](#connect-a-phone-line)
5. [Send calls to a phone number where they should go](#route-a-number)
6. [Set opening hours and holidays](#set-business-hours)
7. [Create a queue and add agents](#create-a-queue)
8. [Build a phone menu (IVR)](#build-an-ivr)
9. [Record calls and choose what AI does with them](#turn-on-recording)
10. [Give the AI a model to use](#add-ai-keys)
11. [Set up an AI agent that answers calls or chats](#set-up-ai-agent)
12. [Add knowledge for AI agents and the agent copilot](#add-knowledge)
13. [Connect your CRM or business system](#connect-crm)
14. [Let an outside AI assistant answer from ZenConnect](#approve-ai-tool)
15. [Let ChatGPT or another AI tool sign in](#connect-chatgpt)
16. [Take web chat, WhatsApp or e-mail](#add-messaging-channel)
17. [Decide who may listen to live calls](#allow-live-listening)
18. [Set how long customer data is kept, and erase a customer on request](#keep-customer-data)
19. [Secure sign-in: two-step sign-in, single sign-on, and who can do what](#secure-sign-in)

<a id="follow-getting-started"></a>
## Follow the getting started checklist

1. Open Administration > Overview and press "Continue setup" (the card shows until every required step is done).
2. Work down the four steps: Install, Connect lines and systems, Teach AI agents, Go live. "Set up" opens the page for each line.
3. Lines tick themselves once the setting is in place; nothing is ticked by hand. Lines marked Optional never hold a step open.
4. Certificate, backups and licence show only to the appliance's own administrators; they are read from System status.

**Done when:** The page says "Ready to go live" and the card on the Overview is gone.

<a id="move-from-another-system"></a>
## Move from 3CX or Genesys

1. On the old system, export what you have. 3CX: Users > Export for people (CSV), and the configuration API's answers for Queues, RingGroups and Receptionists (JSON). Genesys Cloud: the CX as Code export (genesyscloud.tf.json), the people CSV and each inbound call flow as YAML.
2. Open Administration > Overview > "Continue setup" and press "Coming from 3CX or Genesys?". Pick the language your phone menus speak, press "Choose files" and pick all the files together.
3. Look through the preview. Nothing exists yet. "Only items to check" shows what needs your eye: numbers that change, keys that can't be moved, recordings to upload again.
4. Type another number where one is marked "Needs a number", and untick what you don't want. Queues here have numbers from 8000 to 8099; phone menus have four digits.
5. Press "Create". Save the first passwords right away: they are shown once.
6. If something could not be created, press "Create the rest" later. Nothing is made twice, and what was already here is never changed.
7. Work down the move-over checklist: phones, business hours, recordings, phone lines, a trial with a few people, and last of all your main numbers. Keep the old system running for two weeks.

**Done when:** The import says "Moved", every line of the checklist is ticked, and a call to each of your numbers reaches the right place.

<a id="add-a-user"></a>
## Add a person who can sign in and take calls

1. Open Administration > Users and press "Add user".
2. Fill in "Full name" and "Sign-in e-mail". Pick their role (agent, supervisor or company admin).
3. Under "Extension" pick a free extension, or leave it empty for someone who never takes calls.
4. Under "Password" type one for them (it must meet your company's sign-in rules), or leave it empty and copy the "Temporary password" shown once. They sign in with their e-mail or their extension and this password, and can change it under Account.
5. Press "Add user" to save. To let them answer queue calls, also add them to a queue (see "Create a queue").

**Done when:** The person is in the Users list with their extension, and can sign in.

<a id="connect-a-phone-line"></a>
## Connect a phone line from your carrier

1. Open Routing > Voice & chat and press "Add connection".
2. Pick the carrier's way of connecting: "Register with the carrier" (user name and password from the carrier) or "By IP address".
3. Enter the details the carrier gave you. Leave "Advanced SIP" alone unless the carrier asks for a change.
4. Save, then open "Health and log" on the connection: it shows when the line is up.
5. Set the dialling rules once with "Set up dialling" (country code, how numbers are read, emergency numbers) and press "Save dialling settings".

**Done when:** The connection shows as up in "Health and log" and a test call out works.

<a id="route-a-number"></a>
## Send calls to a phone number where they should go

1. Open Routing > Voice & chat and press "Add number".
2. Type the number as the carrier delivers it and choose the connection under "Arrives on".
3. Under "Answer calls to this number" choose where calls go: an IVR, a queue, an AI agent or one person's extension.
4. If this number should also be shown when people call out, tick "Use for outgoing calls by default".
5. Save, then call the number from a mobile to check.

**Done when:** A call to the number reaches the IVR, queue or person you chose.

<a id="set-business-hours"></a>
## Set opening hours and holidays

1. Open Routing > Business hours and press "New schedule".
2. Give it a "Name", pick the "Time zone" and set "Opening hours" for each day ("Add a break" for lunch).
3. Press "Public holidays" to add your country's holidays, or add your own under "Holidays and half days".
4. Press "Save". Use the schedule in an IVR (a "Business hours" step) or on a queue.
5. For an unplanned closure, press "Switch now" and give a "Reason"; "Back to normal hours" ends it.

**Done when:** Calls outside the hours take the closed path of your IVR.

<a id="create-a-queue"></a>
## Create a queue and add agents

1. Open Routing > Queues and press "New queue".
2. Fill in "Name" and a "Queue number" (people can transfer callers to it).
3. Under "Agents in this queue" press "Add agent" for each person. "Who gets the next call" decides the order (for example, the longest idle).
4. Set the "Service level goal" and "Service level time" (for example 80% answered within 20 seconds) and the "Abandon limit".
5. Choose the "Intro, played once" and the "Comfort message, repeated" callers hear while waiting, and where callers go "After the longest wait".
6. Optional: under "Predictive routing" choose "Watch only" first. It learns from past calls which free agent suits each caller and shows when it is ready; "On" uses it and measures the difference against normal routing.
7. To tell callers where they stand, switch on "Say the caller's place in line" and "Say the expected wait". They are spoken in Arabic or English, or both.
8. Save. Point a phone number or an IVR option at the queue.

**Done when:** The queue appears on the Live wallboard and agents in it get its calls.

<a id="build-an-ivr"></a>
## Build a phone menu (IVR)

1. Open Routing > IVRs and press "New IVR".
2. Choose "Describe it" to write what callers should get in plain words and press "Draft it", or start "Blank".
3. In the editor, check each step: the greeting, the keys (1 for sales, 2 for support…), and where each one goes.
4. Press "Save", then "Ring this IVR" to hear it from your own phone.
5. Point a phone number at the IVR (see "Send calls to a phone number").

**Done when:** Calling the number plays your greeting and each key reaches the right place.

<a id="turn-on-recording"></a>
## Record calls and choose what AI does with them

1. Open Services > Recording and AI.
2. Under "Call recording" choose what to "Record" (all calls, queues only, or by extension) and "Keep recordings for (days)".
3. Press "Save recording policy".
4. To record agents' screens as well, check the law and your agreements with staff first. Then under "Screen recording" choose whose screens and for how many days, read the "Notice" your agents must agree to, and press "Save". It needs "Encrypted storage" to be on for recordings.
5. Under "Transcripts, summaries and scoring" choose whether to "Analyse calls" and when the "Transcript after the call" is made, then "Save".

**Done when:** New calls show a recording (and, when analysed, a transcript) in Team call history.

<a id="add-ai-keys"></a>
## Give the AI a model to use

1. Open Services > AI models and keys (company admins only) and press "Add a key".
2. Pick the "Provider", paste the "Key" and press "Test". Keys are stored encrypted and are never shown again.
3. For each task (voice agent, copilot, summaries, live translation…) keep the recommended model or pick "Your choice".
4. Press "Save". Without a key the system runs on its offline model: calls work, but AI features say they need a model.

**Done when:** "Now used" shows your provider for each task.

<a id="set-up-ai-agent"></a>
## Set up an AI agent that answers calls or chats

1. Open Contact center > AI agents and press "New AI agent".
2. Give it a "Name" and write its "Instructions": what it handles, its tone, what it must never do.
3. Under "Hands over to" choose the queue that gets the caller when the AI can't help, and list "Topics that always go to a person".
4. Press "Knowledge base" to give it the articles it may answer from (see "Add knowledge").
5. Press "Save draft", try it with a test call, then "Publish" and switch "Taking calls" on.
6. Point a number or an IVR option at the AI agent.

**Done when:** A test call gets the AI agent, and asking for a person reaches your queue with a handover brief.

<a id="add-knowledge"></a>
## Add knowledge for AI agents and the agent copilot

1. Open AI agents and press "Knowledge base" (or go to AI agents > Knowledge).
2. Press "New knowledge set", name it, and choose who may use it: "Every AI agent", certain AI agents, and/or the "Agent copilot".
3. Press "Add knowledge" and choose "File" (Word, PDF, HTML, Markdown), "Web page" or "Write".
4. When a document has been read, check its sections, then "Publish". Drafts are never used.
5. Use "Search" with a customer's question to see what the AI would find.

**Done when:** Search finds the right article for a typical question, in Arabic and in English.

<a id="connect-crm"></a>
## Connect your CRM or business system

1. Open Contact center > Integrations and press "Connect a system".
2. Pick the system (for example Salesforce or HubSpot) and sign in or paste the details it asks for.
3. Press "Test". When it passes, calls show the customer's record and AI agents can look things up.
4. Under "Permissions" choose which actions people and AI may run (read only, needs approval, or allowed).
5. Under "Users" link each agent to their user in that system, so actions are recorded in their name.

**Done when:** An incoming call from a known customer shows their record on the agent desktop.

<a id="approve-ai-tool"></a>
## Let an outside AI assistant answer from ZenConnect

1. Open Contact center > Integrations > API & webhooks and press "Approve an AI tool" under "Outside AI tools".
2. Name the tool and leave "Figures and colleagues" ticked. Tick "Customer details" or "Changes" only if your company agrees that the maker of the AI tool may receive or do that.
3. Press "Approve". Copy the address and the key into the AI tool's MCP settings; the key is shown once.
4. Use "Change" to add or take away a permission, and "End" when the tool is no longer used.

**Done when:** Ask the AI tool how many callers are waiting. The answer matches the wallboard, and the audit log shows "Outside AI tool asked".

<a id="connect-chatgpt"></a>
## Let ChatGPT or another AI tool sign in

1. Open Contact center > Integrations > API & webhooks. Beside "Sign-in for AI tools" press "Set up".
2. Keep only the AI tools your company trusts in the list, switch it on and press "Save". Copy the address shown there.
3. In the AI tool, add a connection to an MCP server with that address. It sends you back to ZenConnect.
4. Check that the page names the right AI tool, choose what it may see and do, and press "Approve".

**Done when:** The AI tool is in the list as "Connected" and says where it signs in from. If the AI tool cannot find the address, the server is not reachable from the internet.

<a id="add-messaging-channel"></a>
## Take web chat, WhatsApp or e-mail

1. Open Services > Messaging channels and press "Add channel".
2. Choose the kind (web chat, WhatsApp, SMS or e-mail), give it a "Name *" and choose the "Queue" whose agents get its messages.
3. For web chat press "Copy code" and paste it into your website. For the others enter the account details from the provider and press "Check".
4. Reminders (appointments, payments) are set up on the same page once an SMS, WhatsApp or e-mail channel exists.

**Done when:** A test message appears in the Inbox of an agent in that queue.

<a id="allow-live-listening"></a>
## Decide who may listen to live calls

1. Open Supervise > Live team and press "Settings". Until an administrator switches on "Allow listening to live calls", nobody can listen.
2. Choose who may listen (supervisors and administrators, or administrators only) and whether they may listen, whisper and barge.
3. Leave "Tell the agent" on so that agents get a beep and a notice when someone joins. Check your local rules before you switch it off.
4. "Include direct calls" adds calls that did not come through a queue. Leave it off to keep private calls private.
5. Under "Mark an agent after this many minutes" set when a call, a break or a wrap-up counts as long on this page.

**Done when:** "Who listened" lists every session, and the audit log each step of it.

<a id="keep-customer-data"></a>
## Set how long customer data is kept, and erase a customer on request

1. Open Audit log > Customer data and scroll to "Data retention".
2. For each kind of data type the number of days to keep it (30 to 3660), or leave it empty to keep it. Press "Preview" to see how much is older than that; nothing changes.
3. Press "Save". The daily run then only reports what is past the period. Choose "Remove" under "Daily run" and save again only when your company has agreed the period.
4. Transcripts, recordings, reports and voicemail keep their own periods; the links under "Set elsewhere" open those settings.
5. To erase one customer, enter their phone number or e-mail at the top of the page, press "Preview", then "Erase permanently".

**Done when:** "Last result" shows the daily run's counts for each kind of data, and the audit log lists each change and run.

<a id="secure-sign-in"></a>
## Secure sign-in: two-step sign-in, single sign-on, and who can do what

1. Open Account (your name at the top) and press "Turn on two-step sign-in". Type your password, scan the QR code with an authenticator app on your phone and enter the 6-digit code it shows.
2. Save the ten recovery codes in a safe place. Each one signs you in once if your phone is not at hand.
3. Open Audit log > Sign-in and access. Turn on "Require it for administrators"; administrators without it set it up at their next sign-in.
4. If someone loses their phone, press "Reset" next to their name (or "Reset two-step sign-in" in Users).
5. Under "Passwords and sessions", set the shortest password, whether it needs a mix of characters, whether easy guesses are refused, how many earlier passwords are refused, when an account locks after wrong passwords, and how long a console session lasts. Press "Save rules". Unlock someone from "Locked right now" or from Users.
6. To let people sign in with their work account, press "Add provider" under "Single sign-on": enter the issuer address, client ID and secret from the provider's app registration, register the redirect address shown there, and map the provider's groups to roles. Press "Test" to check it can be reached. For a SAML 2.0 provider (Entra ID enterprise app, AD FS, Okta SAML), choose "SAML 2.0": enter the provider's identifier, sign-in address and signing certificate, and give the provider ZenConnect's identifier and the reply address shown in the dialog.
7. To let Microsoft Entra ID or Okta add, change and disable people here, create an API key with the scope directory:write (Developers > API keys) and enter it with the tenant URL shown under "Directory sync" in the directory's provisioning settings. Tick "Groups set roles" and map its groups to roles if the directory should decide roles; the company's last administrator always keeps that role.
8. Under "Who supervisors see", choose "Only the queues they supervise" if each supervisor should watch only their own queues, and press "Save". A queue's supervisors are set on the queue (Routing > Queues, Supervisors and notifications); the card lists each supervisor with their queues and warns about one who has none.
9. Give narrow jobs narrow roles in Users: Quality reviewer (scores calls, scorecards, coaching and recordings, nothing live), Integration admin (integrations, API keys and webhooks only) and Auditor (reads the audit log, this page and the report, changes nothing).
10. Under "Who can do what", check each person's roles, recording rights and queues. "Download CSV" gives the same report for a review.

**Done when:** The administrators list shows "On" for each administrator, Account shows the password rules under "New password", and the audit log lists each change of rule, each reset, each lock and unlock, and each report.

## Pages

- **Email delivery** (Administration > Email delivery): Configure SMTP delivery and the welcome, mobile setup and password reset templates.
- **Admin assistant** (Administration > Admin assistant): Ask about your company's current settings or prepare one change in English or Arabic. Check the company name, target and proposed values before confirming.
- **Overview** (Administration > Overview): The state of the system at a glance: lines, extensions, queues, recent calls and anything that needs attention.
- **Move from another phone system** (Administration > Overview > Continue setup > Coming from 3CX or Genesys?): Brings people, queues, ring groups and phone menus over from 3CX or Genesys export files, with a preview before anything is created and a checklist afterwards.
- **Getting started** (Administration > Overview > Continue setup): The four steps from a new appliance to live calls (install, connect lines and systems, teach AI agents, go live), worked out from what is already set up.
- **Extensions** (Administration > Extensions): Every extension (desk phone, softphone or web phone) with its number, who uses it and its SIP password. Most extensions are made for you when you add a user.
- **Voice & chat** (Routing > Voice & chat): Your carrier connections (SIP trunks), your phone numbers and where each number's calls go, the dialling rules and emergency calling.
- **Call rules and costs** (Routing > Call rules and costs): Who may call where (local, mobile, international), call rates and spending limits, and fraud protection for outgoing calls.
- **Dial codes and voicemail** (Routing > Dial codes and voicemail): The codes people dial on their phone (voicemail, call pickup, conference, status) and the company's voicemail rules.
- **Users** (Administration > Users): Everyone who can sign in, their role and extension. Open a person to change their call handling, voicemail and permissions.
- **Departments and groups** (Administration > Departments and groups): Departments, ring groups, paging and intercom groups, and call pickup groups.
- **Queues** (Routing > Queues): Call queues: who answers, in what order, what callers hear while waiting, service level goals, callbacks and who gets chats and messages.
- **IVRs** (Routing > IVRs): Phone menus: the greeting callers hear and where each key or spoken choice sends them. Draft one by describing it in plain words.
- **Digital receptionist** (Routing > Digital receptionist): A receptionist that callers talk to instead of pressing keys; it routes them by what they say.
- **Business hours** (Routing > Business hours): Opening hours, breaks, public holidays and one-off closures, used by IVRs and queues.
- **Integrations** (Contact center > Integrations): Connections to your CRM and business systems, the actions people and AI may run there, and the record of every run.
- **AI models and keys** (Services > AI models and keys): The AI providers' keys and which model each AI task uses. Company admins only.
- **Desk phones** (Administration > Desk phones): Desk phones that set themselves up from the system: add a phone by its MAC address and assign it to an extension.
- **Team call history** (Contact center > Team call history): Every call with its path, outcome and recording; open a call to hear it and read its transcript and summary.
- **Recording and AI** (Services > Recording and AI): Which calls and screens are recorded and for how long, whether they are stored encrypted, and whether calls get transcripts, summaries, scores and trackers.
- **Audit log** (Services > Audit log): Who changed what and when, including every AI action. The log is chained, so a removed or edited row shows up.
- **System** (Audit log > System): The health of the services, how close the server is to its limits, backups and recovery times, the public status page, the licence and the history of settings changes.
- **Customer data** (Audit log > Customer data): Erase one customer's data on request, and set how long each kind of customer data is kept. Previews show what would go; only a salted fingerprint of an erasure request is kept.
- **Sign-in and access** (Audit log > Sign-in and access): Require two-step sign-in for administrators, reset it for someone who lost their phone, set password and session rules (length, mix, reuse, lock after wrong passwords, idle and longest session) and unlock people, connect single sign-on (Entra ID, Okta, or any OpenID Connect or SAML 2.0 provider) with groups mapped to roles, let a directory add and disable people (SCIM), choose whether supervisors see the whole company or only the queues they supervise, and see who can do what (download it as CSV).
- **Live team** (Supervise > Live team): Every agent who is signed in: what they are doing, for how long, why they are away, and which calls are at risk. Join a call to listen, whisper to the agent or barge in.
- **AI agents** (Contact center > AI agents): The AI agents that answer calls and chats: their instructions, versions, who they hand over to, and their live calls.
- **Knowledge** (AI agents > Knowledge base): The articles and documents AI agents and the agent copilot answer from, in knowledge sets with their own audience.
- **Messaging channels** (Services > Messaging channels): Web chat, WhatsApp, SMS and e-mail accounts, the queue each one feeds, and reminders.
- **Team chat** (Collaborate > Team chat): Chats, teams and channels: posts with threads, mentions and Activity, and calls or meetings from any conversation.
- **Phone & people** (Workspace > Phone & people): Your phone: call anyone, your call history, voicemail and the company directory with presence.
- **Meet** (Collaborate > Meet): Video meetings inside ZenConnect: start one, share the link, and join from a phone by dialling in.
