export const operations: Record<string, string> = {
  campaign: "campaigns",
  channel: "channels",
  ai_agent: "ai-agents",
  skill: "queues",
  audit: "audit",
  dial_codes: "dial-codes",
  mailbox: "dial-codes",
  recording: "recording",
  intelligence: "intelligence",
  knowledge: "ai-agents/knowledge",
  integrations: "integrations",
  reports: "reports",
  analytics: "analytics",
  wallboard: "wallboard",
  quality: "quality",
  inbox: "inbox",
  ai_settings: "ai",
  security: "audit/security",
  privacy: "audit/privacy",
  live_calls: "calls",
  phone_check: "extensions",
  staffing: "queues",
  registrations: "extensions",
  service_levels: "wallboard",
  diagnostics: "overview",
  setup: "overview/getting-started",
};
export const adminPrompt =
  " Additional resources: " +
  Object.keys(operations).join(", ") +
  ". Use list for overviews and guide for tasks requiring the native screen. Use 'guide' for how-to or unsupported edits with the closest resource, empty fields and target. For queue staffing and agents online use staffing, for registered phones use registrations, for live queue performance use service_levels, for configuration problems use diagnostics. For schedule edits return only changed values, never assume a day, timezone or time. For missing creation details return create and the known fields. Treat spelling mistakes as ambiguous if a target is missing.";

const topics: [string, RegExp][] = [
  ["setup", /call (?:cent(?:er|re))|contact cent|مركز الاتصال|setup checklist/i],
  ["user", /\busers?\b|account|مستخدم/i],
  ["extension", /\bextensions?\b|تحويلة|تحويلات/i],
  ["device", /provision|desk phone|handset|جهاز/i],
  ["department", /department|قسم/i],
  ["group", /ring group|مجموعة/i],
  ["schedule", /after hours|working hours|business hours|office hours|holiday|schedule|الدوام|ساعات العمل/i],
  ["queue", /queues?|طابور|طوابير/i],
  ["receptionist", /receptionist|استقبال/i],
  ["ivr", /\bivr|phone menu|الرد الآلي/i],
  ["trunk", /trunk|sip line|ترنك/i],
  ["did", /\bdids?\b|direct number|رقم مباشر/i],
  ["outbound", /outbound|rates?|تكلفة|tariff|cost|صادر/i],
  ["inbound", /inbound|وارد/i],
  ["mailbox", /voicemail|dial code|البريد الصوتي/i],
  ["ai_agent", /ai agent|voice bot|روبوت/i],
  ["campaign", /campaign|حملات|حملة/i],
  ["channel", /channel|whatsapp|messaging|واتساب/i],
  ["recording", /transcript|recording|summary|تسجيل|تلخيص/i],
  ["security", /security|sign.in|mfa|صلاحيات/i],
  ["audit", /audit|تدقيق/i],
  ["quality", /quality|جودة/i],
  ["analytics", /reports?|analytics|تقارير/i],
  ["integrations", /crm|integration/i],
  ["ai_settings", /model|openrouter/i],
  ["agent", /\bagents?\b|وكلاء|موظف/i],
];
export function guideTopics(message: string, suggested: string[] = []) {
  const hits = topics.filter(([, re]) => re.test(message)).map(([k]) => k);
  if (hits.includes("setup") && hits.length > 1) hits.shift();
  const values = hits.length ? hits : suggested;
  return Array.from(new Set(values.length ? values : ["setup"])).slice(0, 7);
}
export const guideQuestion =
  /^(?:please )?(?:how (?:do|can|to|should|would|could|is|does)|help (?:me|with)|guide (?:me|to)|explain|walk me through|what are the steps|كيف|اشرح|ساعدني)/iu;
