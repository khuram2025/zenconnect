/**
 * Help content for the console (build plan P6-14): the help on every page and the guides (administrator,
 * supervisor, agent, shift planning). One source: the in-app help reads it, and `npm run help-docs` writes docs/guides/*.md from
 * it (a unit test keeps those files in step). Plain data only, no imports, so node scripts can read it too.
 *
 * Words follow the screens: button and field names are quoted exactly as they appear.
 */

export type Audience = "admin" | "supervisor" | "agent" | "shifts";

export interface HelpTask {
  /** Stable id, used as the anchor in the guides (#add-a-user). */
  id: string;
  title: string;
  steps: string[];
  /** What the reader sees when it worked. */
  check?: string;
}

export interface PageHelp {
  /** The page's path after the company, e.g. "queues" or "ai-agents/knowledge". */
  path: string;
  title: string;
  /** Where the page is in the menu. */
  menu: string;
  summary: string;
  audience: Audience[];
  /** Tasks done on this page (ids of guide tasks, shown in full in the page's help). */
  tasks: string[];
  tips?: string[];
}

export interface Guide {
  id: Audience;
  title: string;
  intro: string;
  /** Task ids, in the order the guide gives them. */
  tasks: string[];
}

export const TASKS: HelpTask[] = [
  // ---------- administrator: the ten most common tasks ----------
  {
    id: "follow-getting-started",
    title: "Follow the getting started checklist",
    steps: [
      "Open Administration > Overview and press \"Continue setup\" (the card shows until every required step is done).",
      "Work down the four steps: Install, Connect lines and systems, Teach AI agents, Go live. \"Set up\" opens the page for each line.",
      "Lines tick themselves once the setting is in place; nothing is ticked by hand. Lines marked Optional never hold a step open.",
      "Certificate, backups and licence show only to the appliance's own administrators; they are read from System status.",
    ],
    check: "The page says \"Ready to go live\" and the card on the Overview is gone.",
  },
  {
    id: "add-a-user",
    title: "Add a person who can sign in and take calls",
    steps: [
      "Open Administration > Users and press \"Add user\".",
      "Fill in \"Full name\" and \"Sign-in e-mail\". Pick their role (agent, supervisor or company admin).",
      "Under \"Extension\" pick a free extension, or leave it empty for someone who never takes calls.",
      "Under \"Password\" type one for them (it must meet your company's sign-in rules), or leave it empty and copy the \"Temporary password\" shown once. They sign in with their e-mail or their extension and this password, and can change it under Account.",
      "Press \"Add user\" to save. To let them answer queue calls, also add them to a queue (see \"Create a queue\").",
    ],
    check: "The person is in the Users list with their extension, and can sign in.",
  },
  {
    id: "move-from-another-system",
    title: "Move from 3CX or Genesys",
    steps: [
      "On the old system, export what you have. 3CX: Users > Export for people (CSV), and the configuration API's answers for Queues, RingGroups and Receptionists (JSON). Genesys Cloud: the CX as Code export (genesyscloud.tf.json), the people CSV and each inbound call flow as YAML.",
      "Open Administration > Overview > \"Continue setup\" and press \"Coming from 3CX or Genesys?\". Pick the language your phone menus speak, press \"Choose files\" and pick all the files together.",
      "Look through the preview. Nothing exists yet. \"Only items to check\" shows what needs your eye: numbers that change, keys that can't be moved, recordings to upload again.",
      "Type another number where one is marked \"Needs a number\", and untick what you don't want. Queues here have numbers from 8000 to 8099; phone menus have four digits.",
      "Press \"Create\". Save the first passwords right away: they are shown once.",
      "If something could not be created, press \"Create the rest\" later. Nothing is made twice, and what was already here is never changed.",
      "Work down the move-over checklist: phones, business hours, recordings, phone lines, a trial with a few people, and last of all your main numbers. Keep the old system running for two weeks.",
    ],
    check: "The import says \"Moved\", every line of the checklist is ticked, and a call to each of your numbers reaches the right place.",
  },
  {
    id: "connect-a-phone-line",
    title: "Connect a phone line from your carrier",
    steps: [
      "Open Routing > Voice & chat and press \"Add connection\".",
      "Pick the carrier's way of connecting: \"Register with the carrier\" (user name and password from the carrier) or \"By IP address\".",
      "Enter the details the carrier gave you. Leave \"Advanced SIP\" alone unless the carrier asks for a change.",
      "Save, then open \"Health and log\" on the connection: it shows when the line is up.",
      "Set the dialling rules once with \"Set up dialling\" (country code, how numbers are read, emergency numbers) and press \"Save dialling settings\".",
    ],
    check: "The connection shows as up in \"Health and log\" and a test call out works.",
  },
  {
    id: "route-a-number",
    title: "Send calls to a phone number where they should go",
    steps: [
      "Open Routing > Voice & chat and press \"Add number\".",
      "Type the number as the carrier delivers it and choose the connection under \"Arrives on\".",
      "Under \"Answer calls to this number\" choose where calls go: an IVR, a queue, an AI agent or one person's extension.",
      "If this number should also be shown when people call out, tick \"Use for outgoing calls by default\".",
      "Save, then call the number from a mobile to check.",
    ],
    check: "A call to the number reaches the IVR, queue or person you chose.",
  },
  {
    id: "set-business-hours",
    title: "Set opening hours and holidays",
    steps: [
      "Open Routing > Business hours and press \"New schedule\".",
      "Give it a \"Name\", pick the \"Time zone\" and set \"Opening hours\" for each day (\"Add a break\" for lunch).",
      "Press \"Public holidays\" to add your country's holidays, or add your own under \"Holidays and half days\".",
      "Press \"Save\". Use the schedule in an IVR (a \"Business hours\" step) or on a queue.",
      "For an unplanned closure, press \"Switch now\" and give a \"Reason\"; \"Back to normal hours\" ends it.",
    ],
    check: "Calls outside the hours take the closed path of your IVR.",
  },
  {
    id: "create-a-queue",
    title: "Create a queue and add agents",
    steps: [
      "Open Routing > Queues and press \"New queue\".",
      "Fill in \"Name\" and a \"Queue number\" (people can transfer callers to it).",
      "Under \"Agents in this queue\" press \"Add agent\" for each person. \"Who gets the next call\" decides the order (for example, the longest idle).",
      "Set the \"Service level goal\" and \"Service level time\" (for example 80% answered within 20 seconds) and the \"Abandon limit\".",
      "Choose the \"Intro, played once\" and the \"Comfort message, repeated\" callers hear while waiting, and where callers go \"After the longest wait\".",
      "Optional: under \"Predictive routing\" choose \"Watch only\" first. It learns from past calls which free agent suits each caller and shows when it is ready; \"On\" uses it and measures the difference against normal routing.",
      "To tell callers where they stand, switch on \"Say the caller's place in line\" and \"Say the expected wait\". They are spoken in Arabic or English, or both.",
      "Save. Point a phone number or an IVR option at the queue.",
    ],
    check: "The queue appears on the Live wallboard and agents in it get its calls.",
  },
  {
    id: "build-an-ivr",
    title: "Build a phone menu (IVR)",
    steps: [
      "Open Routing > IVRs and press \"New IVR\".",
      "Choose \"Describe it\" to write what callers should get in plain words and press \"Draft it\", or start \"Blank\".",
      "In the editor, check each step: the greeting, the keys (1 for sales, 2 for support…), and where each one goes.",
      "Press \"Save\", then \"Ring this IVR\" to hear it from your own phone.",
      "Point a phone number at the IVR (see \"Send calls to a phone number\").",
    ],
    check: "Calling the number plays your greeting and each key reaches the right place.",
  },
  {
    id: "turn-on-recording",
    title: "Record calls and choose what AI does with them",
    steps: [
      "Open Services > Recording and AI.",
      "Under \"Call recording\" choose what to \"Record\" (all calls, queues only, or by extension) and \"Keep recordings for (days)\".",
      "Press \"Save recording policy\".",
      "To record agents' screens as well, check the law and your agreements with staff first. Then under \"Screen recording\" choose whose screens and for how many days, read the \"Notice\" your agents must agree to, and press \"Save\". It needs \"Encrypted storage\" to be on for recordings.",
      "Under \"Transcripts, summaries and scoring\" choose whether to \"Analyse calls\" and when the \"Transcript after the call\" is made, then \"Save\".",
    ],
    check: "New calls show a recording (and, when analysed, a transcript) in Team call history.",
  },
  {
    id: "add-ai-keys",
    title: "Give the AI a model to use",
    steps: [
      "Open Services > AI models and keys (company admins only) and press \"Add a key\".",
      "Pick the \"Provider\", paste the \"Key\" and press \"Test\". Keys are stored encrypted and are never shown again.",
      "For each task (voice agent, copilot, summaries, live translation…) keep the recommended model or pick \"Your choice\".",
      "Press \"Save\". Without a key the system runs on its offline model: calls work, but AI features say they need a model.",
    ],
    check: "\"Now used\" shows your provider for each task.",
  },
  {
    id: "set-up-ai-agent",
    title: "Set up an AI agent that answers calls or chats",
    steps: [
      "Open Contact center > AI agents and press \"New AI agent\".",
      "Give it a \"Name\" and write its \"Instructions\": what it handles, its tone, what it must never do.",
      "Under \"Hands over to\" choose the queue that gets the caller when the AI can't help, and list \"Topics that always go to a person\".",
      "Press \"Knowledge base\" to give it the articles it may answer from (see \"Add knowledge\").",
      "Press \"Save draft\", try it with a test call, then \"Publish\" and switch \"Taking calls\" on.",
      "Point a number or an IVR option at the AI agent.",
    ],
    check: "A test call gets the AI agent, and asking for a person reaches your queue with a handover brief.",
  },
  {
    id: "add-knowledge",
    title: "Add knowledge for AI agents and the agent copilot",
    steps: [
      "Open AI agents and press \"Knowledge base\" (or go to AI agents > Knowledge).",
      "Press \"New knowledge set\", name it, and choose who may use it: \"Every AI agent\", certain AI agents, and/or the \"Agent copilot\".",
      "Press \"Add knowledge\" and choose \"File\" (Word, PDF, HTML, Markdown), \"Web page\" or \"Write\".",
      "When a document has been read, check its sections, then \"Publish\". Drafts are never used.",
      "Use \"Search\" with a customer's question to see what the AI would find.",
    ],
    check: "Search finds the right article for a typical question, in Arabic and in English.",
  },
  {
    id: "connect-crm",
    title: "Connect your CRM or business system",
    steps: [
      "Open Contact center > Integrations and press \"Connect a system\".",
      "Pick the system (for example Salesforce or HubSpot) and sign in or paste the details it asks for.",
      "Press \"Test\". When it passes, calls show the customer's record and AI agents can look things up.",
      "Under \"Permissions\" choose which actions people and AI may run (read only, needs approval, or allowed).",
      "Under \"Users\" link each agent to their user in that system, so actions are recorded in their name.",
    ],
    check: "An incoming call from a known customer shows their record on the agent desktop.",
  },
  {
    id: "approve-ai-tool",
    title: "Let an outside AI assistant answer from ZenConnect",
    steps: [
      "Open Contact center > Integrations > API & webhooks and press \"Approve an AI tool\" under \"Outside AI tools\".",
      "Name the tool and leave \"Figures and colleagues\" ticked. Tick \"Customer details\" or \"Changes\" only if your company agrees that the maker of the AI tool may receive or do that.",
      "Press \"Approve\". Copy the address and the key into the AI tool's MCP settings; the key is shown once.",
      "Use \"Change\" to add or take away a permission, and \"End\" when the tool is no longer used.",
    ],
    check: "Ask the AI tool how many callers are waiting. The answer matches the wallboard, and the audit log shows \"Outside AI tool asked\".",
  },
  {
    id: "connect-chatgpt",
    title: "Let ChatGPT or another AI tool sign in",
    steps: [
      "Open Contact center > Integrations > API & webhooks. Beside \"Sign-in for AI tools\" press \"Set up\".",
      "Keep only the AI tools your company trusts in the list, switch it on and press \"Save\". Copy the address shown there.",
      "In the AI tool, add a connection to an MCP server with that address. It sends you back to ZenConnect.",
      "Check that the page names the right AI tool, choose what it may see and do, and press \"Approve\".",
    ],
    check: "The AI tool is in the list as \"Connected\" and says where it signs in from. If the AI tool cannot find the address, the server is not reachable from the internet.",
  },
  {
    id: "add-messaging-channel",
    title: "Take web chat, WhatsApp or e-mail",
    steps: [
      "Open Services > Messaging channels and press \"Add channel\".",
      "Choose the kind (web chat, WhatsApp, SMS or e-mail), give it a \"Name *\" and choose the \"Queue\" whose agents get its messages.",
      "For web chat press \"Copy code\" and paste it into your website. For the others enter the account details from the provider and press \"Check\".",
      "Reminders (appointments, payments) are set up on the same page once an SMS, WhatsApp or e-mail channel exists.",
    ],
    check: "A test message appears in the Inbox of an agent in that queue.",
  },
  {
    id: "keep-customer-data",
    title: "Set how long customer data is kept, and erase a customer on request",
    steps: [
      "Open Audit log > Customer data and scroll to \"Data retention\".",
      "For each kind of data type the number of days to keep it (30 to 3660), or leave it empty to keep it. Press \"Preview\" to see how much is older than that; nothing changes.",
      "Press \"Save\". The daily run then only reports what is past the period. Choose \"Remove\" under \"Daily run\" and save again only when your company has agreed the period.",
      "Transcripts, recordings, reports and voicemail keep their own periods; the links under \"Set elsewhere\" open those settings.",
      "To erase one customer, enter their phone number or e-mail at the top of the page, press \"Preview\", then \"Erase permanently\".",
    ],
    check: "\"Last result\" shows the daily run's counts for each kind of data, and the audit log lists each change and run.",
  },
  {
    id: "secure-sign-in",
    title: "Secure sign-in: two-step sign-in, single sign-on, and who can do what",
    steps: [
      "Open Account (your name at the top) and press \"Turn on two-step sign-in\". Type your password, scan the QR code with an authenticator app on your phone and enter the 6-digit code it shows.",
      "Save the ten recovery codes in a safe place. Each one signs you in once if your phone is not at hand.",
      "Open Audit log > Sign-in and access. Turn on \"Require it for administrators\"; administrators without it set it up at their next sign-in.",
      "If someone loses their phone, press \"Reset\" next to their name (or \"Reset two-step sign-in\" in Users).",
      "Under \"Passwords and sessions\", set the shortest password, whether it needs a mix of characters, whether easy guesses are refused, how many earlier passwords are refused, when an account locks after wrong passwords, and how long a console session lasts. Press \"Save rules\". Unlock someone from \"Locked right now\" or from Users.",
      "To let people sign in with their work account, press \"Add provider\" under \"Single sign-on\": enter the issuer address, client ID and secret from the provider's app registration, register the redirect address shown there, and map the provider's groups to roles. Press \"Test\" to check it can be reached. For a SAML 2.0 provider (Entra ID enterprise app, AD FS, Okta SAML), choose \"SAML 2.0\": enter the provider's identifier, sign-in address and signing certificate, and give the provider ZenConnect's identifier and the reply address shown in the dialog.",
      "To let Microsoft Entra ID or Okta add, change and disable people here, create an API key with the scope directory:write (Developers > API keys) and enter it with the tenant URL shown under \"Directory sync\" in the directory's provisioning settings. Tick \"Groups set roles\" and map its groups to roles if the directory should decide roles; the company's last administrator always keeps that role.",
      "Under \"Who supervisors see\", choose \"Only the queues they supervise\" if each supervisor should watch only their own queues, and press \"Save\". A queue's supervisors are set on the queue (Routing > Queues, Supervisors and notifications); the card lists each supervisor with their queues and warns about one who has none.",
      "Give narrow jobs narrow roles in Users: Quality reviewer (scores calls, scorecards, coaching and recordings, nothing live), Integration admin (integrations, API keys and webhooks only) and Auditor (reads the audit log, this page and the report, changes nothing).",
      "Under \"Who can do what\", check each person's roles, recording rights and queues. \"Download CSV\" gives the same report for a review.",
    ],
    check: "The administrators list shows \"On\" for each administrator, Account shows the password rules under \"New password\", and the audit log lists each change of rule, each reset, each lock and unlock, and each report.",
  },

  // ---------- supervisor ----------
  {
    id: "watch-live",
    title: "Watch queues and agents live",
    steps: [
      "Open Contact center > Live wallboard.",
      "The top row shows \"Waiting now\", \"Service level\", \"Answered today\", \"Resolved by AI agents\", \"Abandoned\" and \"Agents available\"; red means a goal is missed. Callers who only reached the phone menu are shown apart as \"menu only\".",
      "\"All queues\", \"Voice\", \"Messaging\" and \"AI agents\" choose what the page counts.",
      "\"Queues\" shows who is waiting, each queue's service level against its goal, and its \"AI share\". \"Customer sentiment · live conversations\" lists every conversation in progress, those at risk first.",
      "The chart shows today by the hour; the grey columns are the forecast for the hours to come.",
      "\"Definitions\" explains how each number is counted. \"Full screen\" is for a wall display.",
      "A red banner shows for 30 minutes when someone dials an emergency number.",
      "\"AI alerts\" appears when a call needs attention (an angry customer, a risk of escalation, a missed compliance line).",
    ],
  },
  {
    id: "follow-live-call",
    title: "Follow a live call",
    steps: [
      "On the Live wallboard, click the agent's call under \"Customer sentiment · live conversations\", or the agent's initials under \"Agents on shift\".",
      "The \"Live transcript\" shows what is being said as it happens.",
      "\"Listen\", \"Whisper\" and \"Barge\" at the bottom join the call, when your company allows it (see \"Coach an agent during a call\").",
    ],
  },
  {
    id: "coach-live-call",
    title: "Coach an agent during a call",
    steps: [
      "Open Supervise > Live team. Agents who may need help are at the top, with the reason: an alert from the supervisor AI, very negative words from the customer, or a long call, break or wrap-up.",
      "On the agent's row press \"Listen\" (nobody hears you), \"Whisper\" (only the agent hears you) or \"Barge\" (everyone hears you). Your own phone rings; the browser phone answers by itself, on another phone pick up.",
      "Press another button to change how you are on the call. The blue bar at the top shows what you are doing.",
      "Press \"Leave call\" or hang up. You are also taken off when the agent leaves the call. While a customer pays by card you hear nothing.",
    ],
    check: "\"Who listened\" shows your session with the agent, the time and what you did.",
  },
  {
    id: "allow-live-listening",
    title: "Decide who may listen to live calls",
    steps: [
      "Open Supervise > Live team and press \"Settings\". Until an administrator switches on \"Allow listening to live calls\", nobody can listen.",
      "Choose who may listen (supervisors and administrators, or administrators only) and whether they may listen, whisper and barge.",
      "Leave \"Tell the agent\" on so that agents get a beep and a notice when someone joins. Check your local rules before you switch it off.",
      "\"Include direct calls\" adds calls that did not come through a queue. Leave it off to keep private calls private.",
      "Under \"Mark an agent after this many minutes\" set when a call, a break or a wrap-up counts as long on this page.",
    ],
    check: "\"Who listened\" lists every session, and the audit log each step of it.",
  },
  {
    id: "approve-copilot-action",
    title: "Approve an action an agent asked for",
    steps: [
      "When an agent runs an action that needs approval (for example a refund over the limit), it appears in your approvals card with its fields.",
      "Approve it to run it in the agent's name, or refuse it with a note the agent sees.",
      "Requests nobody decides expire after two minutes; nothing runs.",
    ],
  },
  {
    id: "review-quality",
    title: "Review quality and coach",
    steps: [
      "Open Contact center > Quality. Every analysed call has a score against your scorecard; low ones are flagged for review.",
      "Open a call to see the transcript, the score per question and the evidence; change an answer if the AI got it wrong.",
      "\"Find calls by what was said\" searches transcripts in Arabic and English.",
      "On the \"Coaching\" tab, turn flagged moments into clips and plans for the agent.",
      "\"Write feedback\" drafts a message from the moments you pick. Read it, change it and press \"Send feedback\": nothing is sent before that. The agent can answer.",
      "An administrator can switch on \"Let the AI look for moments in finished calls\". Each moment shows the exact words it is about. Check them yourself: the AI can be wrong, and it never judges feelings or voice.",
    ],
  },
  {
    id: "read-reports",
    title: "Read reports and ask questions",
    steps: [
      "Open Contact center > Analytics for the overview, queues, agents and all calls; pick the period at the top.",
      "Answered means a person or an AI agent took the call. A caller who only reached the phone menu or the closed message is counted apart as \"menu only\", and answer rates leave those calls out.",
      "Days and hours are in the company's time zone: the one set for reports, else the one of its business hours. Without either, the pages use your computer's.",
      "Use \"Ask AI\" (or Call intelligence) to ask a question in plain words, such as \"why did abandoned calls go up yesterday?\".",
      "Open Contact center > Reports for scheduled and exportable reports.",
    ],
  },
  {
    id: "run-campaign",
    title: "Run an outbound campaign",
    steps: [
      "Open Contact center > Campaigns and press \"New campaign\".",
      "Add the numbers (\"Choose CSV\" or a list from your business system); do-not-call numbers are left out automatically.",
      "Choose the \"Dialing\" mode (preview, progressive or an AI agent), the \"Agents\", the \"Calling hours\" and the \"Retries\".",
      "Set the \"Caller ID number\" and check the \"Caller ID and compliance\" section, then start. \"Pause\" and \"Stop\" are on the campaign.",
    ],
  },

  {
    id: "plan-a-week",
    title: "Plan a week of shifts",
    steps: [
      "Open Supervise > Workforce. On the \"Forecast\" tab, look at the calls each queue expects and the agents they need. For a holiday or a campaign, press \"Change\" on that day and enter more or fewer calls in percent.",
      "On the \"Schedule\" tab, press \"Templates\" once and save your usual shifts with their breaks.",
      "Press \"Add shifts\": pick a template, the days and the agents. Or press \"Copy last week\" and change what differs. Click a shift to change or delete it.",
      "Each day's heading says \"Covered\", or how many agents are short and when. The chart below the week shows agents planned against agents needed.",
      "Press \"Publish\". Agents see the week on their \"My schedule\" page only after that; dashed shifts are not published yet.",
    ],
    check: "The button says \"Published\" and no shift is dashed.",
  },
  {
    id: "follow-adherence",
    title: "See who is off schedule",
    steps: [
      "Open Supervise > Workforce and the \"Adherence\" tab. Agents who are off schedule come first, with what they should be doing and what they are doing.",
      "\"Just off\" means within the minutes your company allows. A call never counts against an agent, even when it runs into a break.",
      "\"By week\" gives each agent's share of planned time kept. Click the number under \"Off schedule\" to see each time.",
    ],
  },
  {
    id: "answer-schedule-requests",
    title: "Answer time off and shift trades",
    steps: [
      "Open Supervise > Workforce and the \"Requests\" tab; the number on the tab is how many wait for you.",
      "Press \"Approve\" or \"Decline\". A reason you add is shown to the agent.",
      "A shift trade reaches you after a colleague accepted it. Approving moves the shifts at once.",
      "\"Add time off\" is for an agent who called in sick; it is approved right away.",
    ],
  },
  // ---------- agent ----------
  {
    id: "take-calls",
    title: "Take calls on the agent desktop",
    steps: [
      "Open Workspace > Agent desktop and press \"Go available\". After a missed queue call you are set to Away: press \"Go available\" there, or in your status menu at the top of any page, to get queue calls again.",
      "Before a break press \"Away\" and pick why (Break, Lunch, Prayer, Meeting, Training and so on). Your supervisor sees the reason, and reports show the time per reason.",
      "When a call rings press A (or the answer button). H holds and resumes, T transfers, E ends the call.",
      "The \"Customer\" card shows who is calling and their history; \"AI assist\" suggests what to say next.",
      "Before the customer gives card details press \"Take a payment\". Ask for them only when the green bar says you can, and press \"Payment finished\" afterwards. A red bar means the call may still be recorded or heard: press \"Try again\" first.",
      "A beep and a blue bar tell you when a supervisor is on your call, unless your company chose not to show it.",
      "After the call, finish the \"Wrap-up\" (outcome and notes, already drafted for you) and press Ctrl+Enter (⌘+Enter on a Mac) to become available again.",
      "If your company records screens, a button at the top asks for your answer; you can take calls either way. After \"I agree\" press \"Share my screen\" and choose your entire screen, again after each reload. Payments and pauses are not kept. \"Turn off screen recording\" on the same button stops it.",
    ],
  },
  {
    id: "use-ai-assist",
    title: "Use AI assist during a call",
    steps: [
      "\"Suggested reply\" is written in the customer's language, with the English beneath when they speak Arabic. \"Use reply\" copies it; say it in your own words.",
      "\"Rephrase\" gives another wording; the thumbs tell us whether it helped.",
      "\"Detected so far\" lists what the AI picked up: language, order numbers, mood, a request for a person.",
      "When the AI proposes an action (look up an order, open a ticket), review the fields and run it. Actions that change data need the customer's agreement first.",
      "With translation on, each line shows beneath it in the other language. \"Translation on/off\" in the transcript header hides it.",
    ],
  },
  {
    id: "answer-messages",
    title: "Answer chats, WhatsApp and e-mails",
    steps: [
      "Open Collaborate > Inbox. New conversations from your queues arrive here; \"Accept\" one to take it.",
      "Read the \"AI summary\" when an AI agent handed it over, then reply. An AI draft may be waiting: edit it before you \"Send\".",
      "\"Transfer\" passes it to a colleague or queue; \"Close conversation\" asks for the outcome.",
    ],
  },
  {
    id: "phone-and-voicemail",
    title: "Make calls, use voicemail and find colleagues",
    steps: [
      "Open Workspace > Phone & people to call a number or a colleague, see who is free, and start a video call.",
      "\"My calls\" lists your calls from every phone and browser you use; \"Voicemail\" plays your messages and, when your company has switched it on, shows them as text.",
      "When someone calls while you talk, they show as waiting: \"Hold and answer\" takes the call and puts the first one on hold, \"Resume\" goes back. Phone settings has a switch to turn call waiting off.",
      "To pass a call on, press \"Transfer\" and type a colleague's name. \"Ask first\" lets you talk to them while the caller waits, then \"Complete transfer\" connects the two.",
      "\"Add call\" and then \"Merge\" puts everyone in one conversation. It lasts while this page is open.",
      "\"Park\" puts the caller on hold for the whole company and shows a code. Anyone can dial that code, or press \"Pick up\" under \"Parked calls\" in the phone. After three minutes the call rings you again.",
      "You can refresh the page during a call: the call goes on. A call that is still ringing ends, and closing the page ends your calls.",
      "Team chat (Collaborate > Team chat) is for quick questions to colleagues during a call.",
    ],
  },
  {
    id: "my-shifts",
    title: "See your shifts, ask for time off and trade a shift",
    steps: [
      "Open Contact center > My schedule for your week: shifts, breaks and approved time off.",
      "\"Ask for time off\" sends whole days or part of a day to your supervisor. You can withdraw it until it starts.",
      "\"Offer\" on a coming shift gives it to a colleague, or swaps it for one of theirs. It stays yours until they accept and, where your company wants it, your supervisor approves.",
      "Shifts colleagues offer you are at the top of the page: press \"Accept\" to take one.",
    ],
  },
  {
    id: "team-chat",
    title: "Chat with colleagues, teams and channels",
    steps: [
      "Open Collaborate > Team chat. The list on the left has your chats, then your teams with their channels; Unread, Chats and Channels narrow it.",
      "Start a chat with + > New chat. In a one-to-one chat, Video and Call reach the colleague; in a group or channel, Meet now starts a meeting and rings the people in it.",
      "Make a team with + > Create a team (public teams anyone can join with + > Join a team; private teams only by invitation). Every team has a General channel; add more from the team's ... menu.",
      "In a channel, Start a post opens a post with a subject and importance (Important or Urgent). Reply under a post to keep the conversation together, or open the thread to see every reply.",
      "Type @ and a name to mention someone. Activity lists mentions, replies to your posts and reactions; Save this message keeps a message under Activity > Saved.",
    ],
    check: "Your post shows in the channel, and a colleague you mentioned sees it under Activity.",
  },
];

export const GUIDES: Guide[] = [
  {
    id: "admin",
    title: "Administrator guide",
    intro: "For company admins setting up ZenConnect. These are the ten most common tasks in the order a new system needs them, plus messaging, customer data and sign-in security. Each one is done in the console; nothing needs the command line.",
    tasks: ["follow-getting-started", "move-from-another-system", "add-a-user", "connect-a-phone-line", "route-a-number", "set-business-hours", "create-a-queue", "build-an-ivr", "turn-on-recording", "add-ai-keys", "set-up-ai-agent", "add-knowledge", "connect-crm", "approve-ai-tool", "connect-chatgpt", "add-messaging-channel", "allow-live-listening", "keep-customer-data", "secure-sign-in"],
  },
  {
    id: "supervisor",
    title: "Supervisor guide",
    intro: "For supervisors running the floor: watching queues live, helping agents on calls, approving actions, reviewing quality and running campaigns.",
    tasks: ["watch-live", "follow-live-call", "coach-live-call", "approve-copilot-action", "review-quality", "read-reports", "run-campaign"],
  },
  {
    id: "agent",
    title: "Agent guide",
    intro: "For agents taking calls and messages: the agent desktop, AI assist, the Inbox and your phone.",
    tasks: ["take-calls", "use-ai-assist", "answer-messages", "phone-and-voicemail", "team-chat"],
  },
  {
    id: "shifts",
    title: "Shift planning guide",
    intro: "For supervisors who plan shifts and for agents who work them: the forecast, the week's schedule, who keeps to it, time off and shift trades.",
    tasks: ["plan-a-week", "follow-adherence", "answer-schedule-requests", "my-shifts"],
  },
];

export const PAGES: PageHelp[] = [
  { path: "email", title: "Email delivery", menu: "Administration > Email delivery", audience: ["admin"], tasks: [],
    summary: "Configure SMTP delivery and the welcome, mobile setup and password reset templates.",
    tips: ["Save the sender and server details before sending a test email.", "Check the recipient inbox. Acceptance by the SMTP server does not guarantee delivery."] },
  { path: "assistant", title: "Admin assistant", menu: "Administration > Admin assistant", audience: ["admin"], tasks: ["add-a-user", "route-a-number"],
    summary: "Ask about your company's current settings or prepare one change in English or Arabic. Check the company name, target and proposed values before confirming.",
    tips: ["Start with 'Show my queues' or 'List business hours'. For a change, include the exact name or number and the new value.",
      "A preview expires after five minutes. Cancel it to revise your request. A saved IVR draft requires separate publication.",
      "Only Applied and verified means ZCC checked the saved result. If verification fails, open the settings before retrying.",
      "OpenRouter processes your message. Keep passwords and keys out of chat. Save any new login password before leaving the page."] },
  { path: "overview", title: "Overview", menu: "Administration > Overview", audience: ["admin", "supervisor"], tasks: [],
    summary: "The state of the system at a glance: lines, extensions, queues, recent calls and anything that needs attention.",
    tips: ["Answered means a person or an AI agent took the call. A caller who only reached the phone menu or the closed message is counted apart as \"menu only\", and answer rates leave those calls out."] },
  { path: "overview/move-over", title: "Move from another phone system", menu: "Administration > Overview > Continue setup > Coming from 3CX or Genesys?", audience: ["admin"], tasks: ["move-from-another-system"],
    summary: "Brings people, queues, ring groups and phone menus over from 3CX or Genesys export files, with a preview before anything is created and a checklist afterwards.",
    tips: ["Passwords and PINs in the files are never read. Office hours, music and recordings are not moved: the checklist reminds you.", "The readers were built from the vendors' published formats and have not been tried with every version's real files. Check the preview against the old system.", "Export files hold names and numbers of your people: delete them from your computer when you are done."] },
  { path: "overview/getting-started", title: "Getting started", menu: "Administration > Overview > Continue setup", audience: ["admin"], tasks: ["follow-getting-started"],
    summary: "The four steps from a new appliance to live calls (install, connect lines and systems, teach AI agents, go live), worked out from what is already set up." },
  { path: "extensions", title: "Extensions", menu: "Administration > Extensions", audience: ["admin"], tasks: ["add-a-user"],
    summary: "Every extension (desk phone, softphone or web phone) with its number, who uses it and its SIP password. Most extensions are made for you when you add a user.",
    tips: ["\"New extension\" makes one for a shared phone (a reception or meeting room).", "\"Reset password\" gives a phone a new SIP password; the phone must be updated too."] },
  { path: "lines", title: "Voice & chat", menu: "Routing > Voice & chat", audience: ["admin"], tasks: ["connect-a-phone-line", "route-a-number"],
    summary: "Your carrier connections (SIP trunks), your phone numbers and where each number's calls go, the dialling rules and emergency calling.",
    tips: ["A connection is \"Operational\" when the carrier confirms the automatic checks, and \"Working\" when it carried a call in the last 24 hours although the carrier does not confirm them. \"Unknown\" means it was not checked yet; it is not a fault."] },
  { path: "call-rules", title: "Call rules and costs", menu: "Routing > Call rules and costs", audience: ["admin"], tasks: [],
    summary: "Who may call where (local, mobile, international), call rates and spending limits, and fraud protection for outgoing calls." },
  { path: "dial-codes", title: "Dial codes and voicemail", menu: "Routing > Dial codes and voicemail", audience: ["admin"], tasks: [],
    summary: "The codes people dial on their phone (voicemail, call pickup, conference, status) and the company's voicemail rules.",
    tips: ["\"Turn new voicemail into text\" adds the words of a message to the phone page, the phone app and the voicemail e-mail. It needs a speech provider in AI models and keys, and works for messages left after you switch it on."] },
  { path: "users", title: "Users", menu: "Administration > Users", audience: ["admin"], tasks: ["add-a-user"],
    summary: "Everyone who can sign in, their role and extension. Open a person to change their call handling, voicemail and permissions.",
    tips: ["\"Import\" adds many people from a CSV file; \"Export\" downloads the list.", "\"Set password\" (in a person's menu or on their page) lets you type a new sign-in password or generate one. They sign in with their e-mail or extension.", "\"Disable sign-in\" keeps the person's history but stops them signing in.", "\"Locked\" means too many wrong passwords: \"Unlock\" in the person's menu lets them try again. \"Sign out everywhere\" ends their sessions on every browser and app, for a lost phone.", "\"Set up phone app\" in a person's menu shows a QR code that the ZenConnect app on their phone scans: it works once, for that person, for 10 minutes. \"Phone app sheets\" prints a 24-hour code for each person you pick. The person's Mobile app tab lists their phones, their last test call, and signs one phone out."] },
  { path: "departments", title: "Departments and groups", menu: "Administration > Departments and groups", audience: ["admin"], tasks: [],
    summary: "Departments, ring groups, paging and intercom groups, and call pickup groups." },
  { path: "queues", title: "Queues", menu: "Routing > Queues", audience: ["admin", "supervisor"], tasks: ["create-a-queue"],
    summary: "Call queues: who answers, in what order, what callers hear while waiting, service level goals, callbacks and who gets chats and messages." },
  { path: "ivr", title: "IVRs", menu: "Routing > IVRs", audience: ["admin"], tasks: ["build-an-ivr"],
    summary: "Phone menus: the greeting callers hear and where each key or spoken choice sends them. Draft one by describing it in plain words." },
  { path: "receptionist", title: "Digital receptionist", menu: "Routing > Digital receptionist", audience: ["admin"], tasks: ["build-an-ivr"],
    summary: "A receptionist that callers talk to instead of pressing keys; it routes them by what they say." },
  { path: "hours", title: "Business hours", menu: "Routing > Business hours", audience: ["admin", "supervisor"], tasks: ["set-business-hours"],
    summary: "Opening hours, breaks, public holidays and one-off closures, used by IVRs and queues." },
  { path: "integrations", title: "Integrations", menu: "Contact center > Integrations", audience: ["admin"], tasks: ["connect-crm", "approve-ai-tool", "connect-chatgpt"],
    summary: "Connections to your CRM and business systems, the actions people and AI may run there, and the record of every run." },
  { path: "ai", title: "AI models and keys", menu: "Services > AI models and keys", audience: ["admin"], tasks: ["add-ai-keys"],
    summary: "The AI providers' keys and which model each AI task uses. Company admins only." },
  { path: "phones", title: "Desk phones", menu: "Administration > Desk phones", audience: ["admin"], tasks: [],
    summary: "Desk phones that set themselves up from the system: add a phone by its MAC address and assign it to an extension." },
  { path: "calls", title: "Team call history", menu: "Contact center > Team call history", audience: ["admin", "supervisor"], tasks: ["turn-on-recording"],
    summary: "Every call with its path, outcome and recording; open a call to hear it and read its transcript and summary.",
    tips: [
      "Answered means a person or an AI agent took the call. A caller who only reached the phone menu or the closed message is counted apart as \"menu only\", and answer rates leave those calls out.",
      "Contact center > Recordings lists only recorded calls. Search by caller or agent, or by \"Words said\" on the call; filter by agent, queue, mood, AI score, why they called, or \"Needs review\" and \"Follow-ups promised\" (press those tiles).",
      "Pick a recording to open its call record: the summary, quality score with evidence, the customer and the call's journey. Switch to \"Waveform and search\" for the waveform, who spoke when and the transcript with \"Find in transcript\" (it opens first after a \"Words said\" search). Keys in that player: Space play or pause, J and L ten seconds back or forward.",
      "If the agent's screen was recorded, it plays under the sound and follows it. Where there is no picture, it says why, for example a payment.",
      "The link button copies a link to the open recording; it only opens for people allowed to hear the call.",
    ] },
  { path: "workforce", title: "Workforce", menu: "Supervise > Workforce", audience: ["supervisor", "shifts"], tasks: ["plan-a-week", "follow-adherence", "answer-schedule-requests"],
    summary: "Plan shifts against the calls you expect, publish them to your agents, see who keeps to them, and answer time off and shift trades.",
    tips: ["The forecast covers calls only: chats and e-mails are not in the agents needed.", "ZenConnect does not check working-hour laws or leave balances."] },
  { path: "schedule", title: "My schedule", menu: "Contact center > My schedule", audience: ["agent", "shifts"], tasks: ["my-shifts"],
    summary: "Your published shifts and breaks, your time off, and trading shifts with colleagues." },
  { path: "quality", title: "Quality", menu: "Contact center > Quality", audience: ["supervisor", "agent"], tasks: ["review-quality"],
    summary: "Scores for every analysed call, topics and reasons for calling, transcript search and coaching. Agents see their own calls and coaching." },
  { path: "recording", title: "Recording and AI", menu: "Services > Recording and AI", audience: ["admin"], tasks: ["turn-on-recording"],
    summary: "Which calls and screens are recorded and for how long, whether they are stored encrypted, and whether calls get transcripts, summaries, scores and trackers." },
  { path: "audit", title: "Audit log", menu: "Services > Audit log", audience: ["admin"], tasks: [],
    summary: "Who changed what and when, including every AI action. The log is chained, so a removed or edited row shows up.",
    tips: ["\"Receipt\" saves the chain's position and fingerprint. Keep one a month outside the appliance (for example in your auditor's e-mail).", "\"Check a receipt\" shows whether anything up to that position changed, even if someone with database access recomputed the whole chain."] },
  { path: "audit/system", title: "System", menu: "Audit log > System", audience: ["admin"], tasks: [],
    summary: "The health of the services, how close the server is to its limits, backups and recovery times, the public status page, the licence and the history of settings changes.",
    tips: ["Capacity shows calls, audio ports, processor and memory over time. Look at it before you add many phones.", "The public status page is off until you switch it on. It shows only whether calls, queues and the console work, never names or numbers."] },
  { path: "system", title: "System", menu: "Audit log > System", audience: ["admin"], tasks: [],
    summary: "The health of the services, how close the server is to its limits, backups and recovery times, the public status page, the licence and the history of settings changes.",
    tips: ["Capacity shows calls, audio ports, processor and memory over time. Look at it before you add many phones.", "The public status page is off until you switch it on. It shows only whether calls, queues and the console work, never names or numbers."] },
  { path: "audit/privacy", title: "Customer data", menu: "Audit log > Customer data", audience: ["admin"], tasks: ["keep-customer-data"],
    summary: "Erase one customer's data on request, and set how long each kind of customer data is kept. Previews show what would go; only a salted fingerprint of an erasure request is kept." },
  { path: "audit/security", title: "Sign-in and access", menu: "Audit log > Sign-in and access", audience: ["admin"], tasks: ["secure-sign-in"],
    summary: "Require two-step sign-in for administrators, reset it for someone who lost their phone, set password and session rules (length, mix, reuse, lock after wrong passwords, idle and longest session) and unlock people, connect single sign-on (Entra ID, Okta, or any OpenID Connect or SAML 2.0 provider) with groups mapped to roles, let a directory add and disable people (SCIM), choose whether supervisors see the whole company or only the queues they supervise, and see who can do what (download it as CSV)." },
  { path: "wallboard", title: "Live wallboard", menu: "Contact center > Live wallboard", audience: ["supervisor"], tasks: ["watch-live", "follow-live-call", "approve-copilot-action"],
    summary: "Queues, agents and AI agents live: waiting callers, service level, sentiment and alerts. Open a call to read its transcript." },
  { path: "live-team", title: "Live team", menu: "Supervise > Live team", audience: ["supervisor", "admin"], tasks: ["coach-live-call", "allow-live-listening"],
    summary: "Every agent who is signed in: what they are doing, for how long, why they are away, and which calls are at risk. Join a call to listen, whisper to the agent or barge in.",
    tips: ["\"Needs attention\" uses the customer's words, alerts and time. Nobody's feelings are read from their voice."] },
  { path: "ai-agents", title: "AI agents", menu: "Contact center > AI agents", audience: ["admin", "supervisor"], tasks: ["set-up-ai-agent"],
    summary: "The AI agents that answer calls and chats: their instructions, versions, who they hand over to, and their live calls." },
  { path: "ai-agents/knowledge", title: "Knowledge", menu: "AI agents > Knowledge base", audience: ["admin", "supervisor"], tasks: ["add-knowledge"],
    summary: "The articles and documents AI agents and the agent copilot answer from, in knowledge sets with their own audience." },
  { path: "reports", title: "Reports", menu: "Contact center > Reports", audience: ["supervisor"], tasks: ["read-reports"],
    summary: "Standard and scheduled reports with exports." },
  { path: "analytics", title: "Analytics", menu: "Contact center > Analytics", audience: ["supervisor"], tasks: ["read-reports"],
    summary: "Calls, queues, agents and conversations over any period, and Ask AI for questions in plain words." },
  { path: "intelligence", title: "Call intelligence", menu: "Contact center > Call intelligence", audience: ["supervisor"], tasks: ["read-reports"],
    summary: "Every call with its transcript, AI summary, quality score and customer, and what customers call about: topics, trends, AI-handled calls and questions to your data.",
    tips: ["Calls lists every call; pick one to open its record with the player, transcript, summary, score and customer.", "Trends shows topics, mood and the Ask your contact center box."] },
  { path: "inbox", title: "Inbox", menu: "Collaborate > Inbox", audience: ["agent", "supervisor"], tasks: ["answer-messages"],
    summary: "Chats, WhatsApp, SMS and e-mails from your queues, with AI summaries and drafts." },
  { path: "campaigns", title: "Campaigns", menu: "Contact center > Campaigns", audience: ["supervisor"], tasks: ["run-campaign"],
    summary: "Outbound calling campaigns run by agents or AI agents, with lists, calling hours, retries and results." },
  { path: "channels", title: "Messaging channels", menu: "Services > Messaging channels", audience: ["admin"], tasks: ["add-messaging-channel"],
    summary: "Web chat, WhatsApp, SMS and e-mail accounts, the queue each one feeds, and reminders." },
  { path: "agent", title: "Agent desktop", menu: "Workspace > Agent desktop", audience: ["agent"], tasks: ["take-calls", "use-ai-assist"],
    summary: "Where agents take queue calls: the caller, the live transcript, AI assist and the wrap-up.",
    tips: ["Shortcuts: A answer, H hold or resume, T transfer, E end, Ctrl+Enter (⌘+Enter) finish the wrap-up."] },
  { path: "team", title: "Team chat", menu: "Collaborate > Team chat", audience: ["agent", "supervisor", "admin"], tasks: ["team-chat"],
    summary: "Chats, teams and channels: posts with threads, mentions and Activity, and calls or meetings from any conversation." },
  { path: "phone", title: "Phone & people", menu: "Workspace > Phone & people", audience: ["agent", "supervisor", "admin"], tasks: ["phone-and-voicemail"],
    summary: "Your phone: call anyone, your call history, voicemail and the company directory with presence." },
  { path: "meet", title: "Meet", menu: "Collaborate > Meet", audience: ["agent", "supervisor", "admin"], tasks: [],
    summary: "Video meetings inside ZenConnect: start one, share the link, and join from a phone by dialling in." },
  { path: "help", title: "Help", menu: "Help", audience: ["admin", "supervisor", "agent"], tasks: [],
    summary: "The guides for administrators, supervisors and agents. Press ? on any page for that page's help." },
];

export const taskById = (id: string) => TASKS.find((t) => t.id === id);

/** The help for a path after the company ("queues", "users/123", "ai-agents/knowledge"). */
export function helpFor(path: string): PageHelp | undefined {
  const p = path.replace(/^\/+|\/+$/g, "");
  let best: PageHelp | undefined;
  for (const h of PAGES) {
    if ((p === h.path || p.startsWith(h.path + "/")) && (!best || h.path.length > best.path.length)) best = h;
  }
  return best;
}

/** A guide as Markdown (docs/guides/<id>.md). */
export function guideMarkdown(g: Guide): string {
  const out = [`# ${g.title}`, "", `<!-- Generated from services/web-admin/web/src/help/content.ts by npm run help-docs. Edit that file, not this one. -->`, "", g.intro, ""];
  out.push("## Contents", "");
  g.tasks.forEach((id, i) => out.push(`${i + 1}. [${taskById(id)!.title}](#${id})`));
  out.push("");
  for (const id of g.tasks) {
    const t = taskById(id)!;
    out.push(`<a id="${id}"></a>`, `## ${t.title}`, "");
    t.steps.forEach((s, i) => out.push(`${i + 1}. ${s}`));
    if (t.check) out.push("", `**Done when:** ${t.check}`);
    out.push("");
  }
  out.push("## Pages", "");
  for (const p of PAGES.filter((x) => x.audience.includes(g.id) && x.path !== "help" && x.path !== "system")) {
    out.push(`- **${p.title}** (${p.menu}): ${p.summary}`);
  }
  out.push("");
  return out.join("\n");
}
