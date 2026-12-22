import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, HelpCircle, Info, Wrench, XCircle } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { cn } from "@/lib/cn";

/**
 * /status: the public status page (ADR 0170), in English and Arabic, for people who have no account here. The
 * console's own texts are translated elsewhere; this page has its own, because it follows the visitor's language.
 */

type State = "up" | "degraded" | "down" | "unknown";
export interface StatusNotice {
  id: string; kind: "maintenance" | "incident" | "info"; title_en: string; title_ar: string; body_en: string; body_ar: string;
  starts_at: string; ends_at: string | null;
}
interface PublicStatus {
  name_en: string; name_ar: string; checked_at: string | null; state: State;
  components: Array<{ id: string; state: State; uptime_pct: number | null; days: Array<number | null> }>;
  notices: StatusNotice[];
}
type Lang = "en" | "ar";

const TEXT = {
  en: {
    title: "Service status", other: "العربية", off: "There is no status page here", offText: "It has not been turned on.", failed: "The status is not known",
    failedText: "The server does not answer. Calls may be affected. This page tries again by itself.",
    all: { up: "Everything works", degraded: "Parts of the service have a problem", down: "Something does not work", unknown: "The status is not known right now" },
    state: { up: "Works", degraded: "Has a problem", down: "Does not work", unknown: "Not known" },
    parts: { calls: "Phone calls", queues: "Queues and menus", console: "Console and sign-in", messages: "Messages and team chat", meetings: "Meetings", assistants: "AI assistants", reports: "Recordings and reports" } as Record<string, string>,
    now: "Now", planned: "Planned", before: "Earlier", kind: { maintenance: "Planned work", incident: "Incident", info: "Information" }, open: "until further notice",
    checked: (t: string) => `Checked ${t}. Updates by itself.`, days: "90 days ago", today: "Today",
    uptime: (p: string) => `${p} in 90 days`, day: (d: string, p: string | null) => (p ? `${d}: worked ${p} of the time` : `${d}: not measured`),
    bars: (n: number, bad: number) => `${n} days measured, ${bad} with a problem`, zone: "Times are in your own time zone. Days are UTC days.",
  },
  ar: {
    title: "حالة الخدمة", other: "English", off: "لا توجد صفحة حالة هنا", offText: "لم يتم تفعيلها.", failed: "الحالة غير معروفة",
    failedText: "الخادم لا يستجيب، وقد تتأثر المكالمات. تعيد هذه الصفحة المحاولة تلقائيًا.",
    all: { up: "كل شيء يعمل", degraded: "توجد مشكلة في أجزاء من الخدمة", down: "يوجد جزء لا يعمل", unknown: "الحالة غير معروفة الآن" },
    state: { up: "يعمل", degraded: "توجد مشكلة", down: "لا يعمل", unknown: "غير معروف" },
    parts: { calls: "المكالمات الهاتفية", queues: "قوائم الانتظار والقوائم الصوتية", console: "لوحة التحكم وتسجيل الدخول", messages: "الرسائل ومحادثات الفريق", meetings: "الاجتماعات", assistants: "مساعدو الذكاء الاصطناعي", reports: "التسجيلات والتقارير" } as Record<string, string>,
    now: "الآن", planned: "مخطط له", before: "سابقًا", kind: { maintenance: "أعمال مخطط لها", incident: "عطل", info: "معلومة" }, open: "حتى إشعار آخر",
    checked: (t: string) => `آخر فحص ${t}. تُحدَّث الصفحة تلقائيًا.`, days: "قبل 90 يومًا", today: "اليوم",
    uptime: (p: string) => `${p} خلال 90 يومًا`, day: (d: string, p: string | null) => (p ? `${d}: عمل ${p} من الوقت` : `${d}: لا توجد قياسات`),
    bars: (n: number, bad: number) => `عدد الأيام المقيسة ${n}، ومنها ${bad} فيها مشكلة`, zone: "الأوقات بتوقيتك المحلي، والأيام بالتوقيت العالمي.",
  },
};

const ICON = { up: CheckCircle2, degraded: AlertTriangle, down: XCircle, unknown: HelpCircle };
const INK: Record<State, string> = { up: "text-success", degraded: "text-warning", down: "text-danger", unknown: "text-muted-fg" };
const NOTICE_ICON = { maintenance: Wrench, incident: AlertTriangle, info: Info };

const firstLang = (): Lang => {
  const asked = new URLSearchParams(window.location.search).get("lang");
  if (asked === "ar" || asked === "en") return asked;
  return navigator.language.toLowerCase().startsWith("ar") ? "ar" : "en";
};
/** Rounded down, so 99.996% never reads as 100%. Western digits in both languages, as in the console. */
const percent = (v: number) => `${(v >= 100 ? 100 : Math.floor(v * 100) / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}%`;

/** One bar a day. Height says the same as colour: full = no problem, lower = worse, a stub = not measured. */
function Bars({ days, lang }: { days: Array<number | null>; lang: Lang }) {
  const t = TEXT[lang];
  const locale = lang === "ar" ? "ar-u-nu-latn-ca-gregory" : "en-GB";
  const today = Math.floor(Date.now() / 86_400_000);
  const measured = days.filter((d): d is number => d !== null);
  return (
    <div>
      <div className="flex h-8 items-end gap-[2px]" role="img" aria-label={t.bars(measured.length, measured.filter((d) => d < 99.9).length)}>
        {days.map((d, i) => {
          const date = new Date((today - (days.length - 1 - i)) * 86_400_000).toLocaleDateString(locale, { timeZone: "UTC", day: "numeric", month: "long" });
          return <span key={i} title={t.day(date, d === null ? null : percent(d))} data-day={d === null ? "none" : d >= 99.9 ? "ok" : d >= 98 ? "some" : "bad"}
            className={cn("min-w-0 flex-1 rounded-[2px] hover:opacity-70", i < days.length - 30 && "max-sm:hidden", d === null ? "h-1/4 bg-muted-fg/30" : d >= 99.9 ? "h-full bg-success" : d >= 98 ? "h-3/4 bg-warning" : "h-1/2 bg-danger")} />;
        })}
      </div>
      <div className="mt-1 flex justify-between text-[11.5px] text-muted-fg" aria-hidden><span className="max-sm:invisible">{t.days}</span><span>{t.today}</span></div>
    </div>
  );
}

function Notices({ title, list, lang }: { title: string; list: StatusNotice[]; lang: Lang }) {
  if (!list.length) return null;
  const t = TEXT[lang];
  const when = (s: string) => new Date(s).toLocaleString(lang === "ar" ? "ar-u-nu-latn-ca-gregory" : "en-GB", { dateStyle: "medium", timeStyle: "short" });
  return (
    <section aria-label={title} className="space-y-3">
      <h2 className="text-[15px] font-semibold">{title}</h2>
      {list.map((n) => {
        const Icon = NOTICE_ICON[n.kind];
        // Without a text in the visitor's language the other one is shown, marked as what it is.
        const ar = lang === "ar" && !!n.title_ar;
        const body = ar ? n.body_ar || n.body_en : n.body_en;
        const bodyAr = ar && !!n.body_ar;
        return (
          <article key={n.id} className="rounded-xl border border-border bg-card p-4">
            <div className="flex items-start gap-3">
              <Icon className={cn("mt-0.5 h-4 w-4 shrink-0", n.kind === "incident" ? "text-danger" : "text-primary")} aria-hidden />
              <div className="min-w-0 flex-1">
                <h3 className="text-[14px] font-medium" lang={ar ? "ar" : "en"} dir={ar ? "rtl" : "ltr"}>{ar ? n.title_ar : n.title_en}</h3>
                <p className="text-[12.5px] text-muted-fg">{t.kind[n.kind]} · {when(n.starts_at)} – {n.ends_at ? when(n.ends_at) : t.open}</p>
                {body && <p className="mt-2 whitespace-pre-line break-words text-[13.5px]" lang={bodyAr ? "ar" : "en"} dir={bodyAr ? "rtl" : "ltr"}>{body}</p>}
              </div>
            </div>
          </article>
        );
      })}
    </section>
  );
}

export function StatusPage() {
  const [lang, setLang] = useState<Lang>(firstLang);
  const t = TEXT[lang];
  const res = useQuery({
    queryKey: ["status-page"], queryFn: () => api<PublicStatus>("/status-page"), refetchInterval: 30_000, retry: false,
    // Keep looking in a background tab: a visitor leaves this open during an outage.
    refetchIntervalInBackground: true,
  });
  const name = res.data ? (lang === "ar" ? res.data.name_ar || res.data.name_en : res.data.name_en) : "";
  useEffect(() => {
    const el = document.documentElement;
    const before = [el.lang, el.dir] as const;
    el.lang = lang; el.dir = lang === "ar" ? "rtl" : "ltr";
    document.title = name ? `${t.title} · ${name}` : t.title;
    return () => { [el.lang, el.dir] = before; };
  }, [lang, name, t]);
  const swap = () => {
    const next = lang === "ar" ? "en" : "ar";
    const q = new URLSearchParams(window.location.search);
    q.set("lang", next);
    window.history.replaceState(null, "", `${window.location.pathname}?${q}`);
    setLang(next);
  };

  const off = res.error instanceof ApiError && res.error.status === 404;
  const st = res.error ? null : res.data;
  const now = Date.now();
  const notices = st?.notices ?? [];
  const over = (n: StatusNotice) => !!n.ends_at && Date.parse(n.ends_at) <= now;
  const Icon = st ? ICON[st.state] : HelpCircle;
  return (
    <main className="min-h-screen bg-bg px-4 py-8 text-fg sm:py-12">
      <div className="mx-auto max-w-3xl space-y-6">
        <header className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <p className="break-words text-[13px] text-muted-fg">{name}</p>
            <h1 className="text-2xl font-semibold tracking-tight">{t.title}</h1>
          </div>
          <button type="button" onClick={swap} lang={lang === "ar" ? "en" : "ar"} className="shrink-0 rounded-lg border border-border bg-card px-3 py-1.5 text-[13px] font-medium hover:bg-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-primary">{t.other}</button>
        </header>
        {!res.isLoading && (
          <div className="flex items-center gap-3 rounded-2xl border border-border bg-card p-5" role="status" data-state={st?.state ?? "unknown"}>
            <Icon className={cn("h-7 w-7 shrink-0", st ? INK[st.state] : "text-muted-fg")} aria-hidden />
            <div>
              <p className="text-[17px] font-semibold">{st ? t.all[st.state] : off ? t.off : t.failed}</p>
              <p className="text-[13px] text-muted-fg">{st ? (st.checked_at ? t.checked(new Date(st.checked_at).toLocaleTimeString("en-GB")) : null) : off ? t.offText : t.failedText}</p>
            </div>
          </div>
        )}
        <Notices title={t.now} list={notices.filter((n) => !over(n) && Date.parse(n.starts_at) <= now)} lang={lang} />
        <Notices title={t.planned} list={notices.filter((n) => Date.parse(n.starts_at) > now)} lang={lang} />
        {st && (
          <ul className="divide-y divide-border rounded-2xl border border-border bg-card" aria-label={t.title}>
            {st.components.map((c) => {
              const I = ICON[c.state];
              return (
                <li key={c.id} className="space-y-2.5 p-5" data-component={c.id} data-state={c.state}>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <h2 className="mr-auto text-[14.5px] font-medium rtl:ml-auto rtl:mr-0">{t.parts[c.id] ?? c.id}</h2>
                    {c.uptime_pct !== null && <span className="text-[12.5px] text-muted-fg">{t.uptime(percent(c.uptime_pct))}</span>}
                    <span className="inline-flex items-center gap-1.5 text-[13px]"><I className={cn("h-4 w-4", INK[c.state])} aria-hidden />{t.state[c.state]}</span>
                  </div>
                  <Bars days={c.days} lang={lang} />
                </li>
              );
            })}
          </ul>
        )}
        <Notices title={t.before} list={notices.filter(over)} lang={lang} />
        {st && <p className="text-[12px] text-muted-fg">{t.zone}</p>}
      </div>
    </main>
  );
}
