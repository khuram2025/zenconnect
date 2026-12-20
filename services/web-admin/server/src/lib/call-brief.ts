export type Turn = { speaker: string; text: string };

const problem = /\b(?:cannot|can't|couldn't|unable|failed|missing|wrong|late|problem|error|issue|lost|charged|broken|not working|doesn't|didn't|no available|no slots|haven't|still waiting)\b|مشكلة|ما (?:قدرت|لقيت|اشتغل|وصل)|لم |لا (?:أستطيع|يوجد|يعمل)|تعذر|تأخ|خصم|خطأ|فقدت/iu;
const request = /\b(?:need|want|would like|please|help|how|where|when|why|can|could|refund|change)\b|أريد|اريد|أحتاج|احتاج|ممكن|كيف|متى|وين|أين|استرجاع|أبغى|ابي|[?؟]/iu;
const response = /\b(?:you can|try|please|i will|i'll|we will|we'll|sent|confirmed|scheduled|cancelled|refunded|resolved|open|closed|available|submitted|cannot|unable)\b|يمكنك|بإمكانك|تقدر|سوف|سأ|حاول|يرجى|تم |متاح|لا يمكن/iu;
const filler = /^(?:ok(?:ay)?|yes|no|fine|great|hello|hi|good (?:morning|evening|day|bye)|thanks?(?: a lot)?|thank you(?: very much)?|مرحبا|السلام عليكم|شكرا|شكراً|نعم|لا|تمام|مع السلامة)[\s.!،,؟?]*$/iu;
const languageSwitch = /(?:speak|switch to|reply in) (?:arabic|english)\b|(?:تتكلم|نتكلم) (?:بالعربي|بالإنجليزي)/iu;

function clip(text: string) {
  if (text.length <= 190) return text;
  return text.slice(0, 190).replace(/\s+\S*$/, "") + "…";
}

// Use indirect speech for clear first-person statements and quote anything ambiguous.
function describe(text: string, who: string, ar: boolean) {
  const quoted = ar ? "«" + clip(text) + "»" : "“" + clip(text) + "”";
  if (ar) {
    const ask = text.match(/^(?:أريد|اريد|احتاج|أحتاج|أبغى)\s+(.+)/u);
    return who + (ask ? " طلب " + clip(ask[1]!) : " قال " + quoted);
  }
  const rest = (s: string) => clip(s.replace(/\bmy\b/gi, "their").replace(/\bme\b/gi, "them")
    .replace(/\bmyself\b/gi, "themselves").replace(/[.!]+$/, "")) + ".";
  const action = text.match(/^I (?:want|need|would like|wanted|tried|was trying) to (.+)$/i);
  const failure = text.match(/^I (?:can't|cannot|couldn't|was unable to) (.+)$/i);
  const question = text.match(/^(?:can|could|may) I (.+?)\??$/i);
  const indirect = action?.[1] ?? failure?.[1] ?? question?.[1];
  if (indirect && !/\b(?:I|you|your|we|our)\b/i.test(indirect)) {
    if (failure) return who + " could not " + rest(indirect);
    if (question) return who + " asked if they could " + rest(indirect);
    return who + (/^I (tried|was trying)/i.test(text) ? " tried to " : " wanted to ") + rest(indirect);
  }
  return who + (request.test(text) && /[?؟]$/.test(text) ? " asked " : " reported ") + quoted;
}

// A request or suggestion is never treated as a completed action.
export function transcriptBrief(turns: Turn[], internal: boolean): string | null {
  const lines = turns.flatMap(({ speaker, text }) => text.split(/(?<=[.!?؟])\s+|\n+/u)
    .map(s => ({ speaker, text: s.trim().replace(/\s+/g, " ") })))
    .filter(x => x.text.length >= 5 && !filler.test(x.text) && !languageSwitch.test(x.text)
      && !/^\(speech,|^\[unclear\]/i.test(x.text));
  const callers = lines.filter(x => ["customer", "caller"].includes(x.speaker));
  const issue = callers.find(x => problem.test(x.text));
  const ask = callers.find(x => request.test(x.text) && x.text !== issue?.text);
  const focus = issue ?? ask ?? callers[0];
  if (!focus) return null;
  const answer = lines.slice(lines.indexOf(focus) + 1).reverse().find(x =>
    ["agent", "recipient", "ai"].includes(x.speaker) && !/[?؟]/.test(x.text) &&
    !/^(?:could|can|would|do|did|هل)\s/i.test(x.text) && response.test(x.text));
  const ar = /\p{Script=Arabic}/u.test(focus.text);
  const who = ar ? (internal ? "المتصل" : "العميل") : (internal ? "The caller" : "The customer");
  const quote = (s: string) => ar ? "«" + clip(s) + "»" : "“" + clip(s) + "”";
  const points = [focus, ...(issue && ask ? [ask] : [])].sort((a,b) => lines.indexOf(a) - lines.indexOf(b));
  const lead = points.map((x, i) => describe(x.text, i && !ar ? "They" : who, ar)).join(" ");
  return answer ? lead + (ar ? " وكان الرد " : " The response was ") + quote(answer.text) : lead;
}
