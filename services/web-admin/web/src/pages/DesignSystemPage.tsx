import { useEffect, useState, type ReactNode } from "react";
import { Bot, Headphones, PhoneIncoming, Smile, Timer } from "lucide-react";
import { Card } from "@/components/ui/card";
import {
  AvatarChip, BarList, DataTable, DemoDataPill, Funnel, Heatmap, KpiTile, LineArea, ProgressCell, Ring, SegmentedControl,
  seriesColor, Sparkline, SplitBar, StackedBars, StatusPill, ToolCallChip, TranscriptBubble, type Column,
} from "@/components/ds";
import { useTheme } from "@/lib/theme";

/**
 * Living documentation of the design system (build plan P0-02, docs/design-system.md): every element
 * on the deck's nine mock screens, with demo data for the fictional "Northwind Demo". Public (no
 * sign-in, no real data) so the accessibility and visual-regression checks can open it directly.
 * ?theme=light|dark picks the theme without saving it.
 */

const HOURS = ["08", "09", "10", "11", "12", "13", "14", "15", "16", "17"];
const AI = [42, 61, 88, 96, 74, 69, 90, 83, 57, 38];
const PEOPLE = [31, 44, 52, 49, 40, 46, 55, 47, 36, 22];
const SL = [91, 88, 79, 76, 84, 86, 78, 82, 89, 93];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const HEAT_H = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, "0"));
function heatValue(d: string, h: string) {
  const day = DAYS.indexOf(d), hr = Number(h);
  if (hr < 7 || hr > 21 || day === 5) return hr < 7 || hr > 22 ? null : 4;
  return Math.round(18 + 60 * Math.exp(-((hr - 11) ** 2) / 10) + 30 * Math.exp(-((hr - 16) ** 2) / 6) + (day === 0 ? 15 : 0) - day * 2);
}

interface QueueRow { id: string; name: string; lang: string; waiting: number; longest: number; sl: number; ai: number; agents: number }
const QUEUES: QueueRow[] = [
  { id: "q1", name: "Customer support", lang: "English, Arabic", waiting: 4, longest: 48, sl: 86, ai: 64, agents: 14 },
  { id: "q2", name: "Billing", lang: "English", waiting: 1, longest: 22, sl: 92, ai: 71, agents: 6 },
  { id: "q3", name: "Arabic support", lang: "Arabic", waiting: 6, longest: 131, sl: 68, ai: 52, agents: 9 },
  { id: "q4", name: "Sales", lang: "English", waiting: 0, longest: 0, sl: 97, ai: 38, agents: 5 },
  { id: "q5", name: "VIP", lang: "English, Arabic", waiting: 2, longest: 75, sl: 79, ai: 12, agents: 4 },
];

const queueColumns: Array<Column<QueueRow>> = [
  { key: "name", header: "Queue", cell: (r) => <span><span className="block font-medium">{r.name}</span><span className="text-[11px] text-muted-fg">{r.lang}</span></span>, sort: (r) => r.name },
  { key: "waiting", header: "Waiting", align: "right", cell: (r) => r.waiting, sort: (r) => r.waiting },
  { key: "longest", header: "Longest wait", align: "right", priority: 2, cell: (r) => `${Math.floor(r.longest / 60)}:${String(r.longest % 60).padStart(2, "0")}`, sort: (r) => r.longest },
  { key: "sl", header: "Service level", width: "140px", cell: (r) => <ProgressCell value={r.sl} target={80} inline label={`${r.name} service level`} />, sort: (r) => r.sl },
  { key: "ai", header: "Resolved by AI", width: "130px", priority: 2, cell: (r) => <ProgressCell value={r.ai} inline label={`${r.name} resolved by AI`} />, sort: (r) => r.ai },
  { key: "agents", header: "Agents", align: "right", priority: 3, cell: (r) => r.agents, sort: (r) => r.agents },
  { key: "state", header: "State", cell: (r) => r.sl >= 80 ? <StatusPill tone="success" dot>On target</StatusPill> : r.sl >= 70 ? <StatusPill tone="warning" dot>At risk</StatusPill> : <StatusPill tone="danger" dot>Behind</StatusPill> },
];

function Section({ id, title, doc, children }: { id: string; title: string; doc: ReactNode; children: ReactNode }) {
  return (
    <section aria-labelledby={`${id}-h`} className="space-y-3">
      <div>
        <h2 id={`${id}-h`} className="text-[15px] font-semibold">{title}</h2>
        <p className="mt-0.5 max-w-3xl text-[12.5px] text-muted-fg">{doc}</p>
      </div>
      {children}
    </section>
  );
}

function Swatch({ name, value, text }: { name: string; value: string; text?: string }) {
  return (
    <div className="flex items-center gap-2 text-[12px]">
      <span className="h-6 w-6 shrink-0 rounded-md border border-border" style={{ background: value }} aria-hidden />
      <span><span className="block font-medium">{name}</span>{text && <span className="text-[11px] text-muted-fg">{text}</span>}</span>
    </div>
  );
}

export function DesignSystemPage() {
  const { setTheme } = useTheme();
  const [mode, setMode] = useState<"light" | "dark">(() => (new URLSearchParams(location.search).get("theme") === "dark" || document.documentElement.classList.contains("dark") ? "dark" : "light"));
  const [range, setRange] = useState<"today" | "7d" | "30d">("today");
  const [channel, setChannel] = useState<"all" | "voice" | "chat" | "whatsapp">("all");
  useEffect(() => {
    const fromUrl = new URLSearchParams(location.search).get("theme");
    if (fromUrl) document.documentElement.classList.toggle("dark", mode === "dark");
    else setTheme(mode);
  }, [mode, setTheme]);
  useEffect(() => { document.title = "Design system · ZenConnect"; }, []);

  return (
    <div className="min-h-screen bg-bg">
      <header className="sticky top-0 z-10 border-b border-border bg-card/95 backdrop-blur">
        <div className="mx-auto flex max-w-[1240px] flex-wrap items-center gap-3 px-4 py-3 sm:px-6">
          <div className="min-w-0">
            <p className="text-[11.5px] font-medium text-muted-fg">ZenConnect</p>
            <h1 className="text-[19px] font-semibold tracking-tight">Design system</h1>
          </div>
          <DemoDataPill />
          <div className="ml-auto"><SegmentedControl label="Theme" value={mode} onChange={setMode} options={[{ value: "light", label: "Light" }, { value: "dark", label: "Dark" }]} /></div>
        </div>
      </header>

      <main className="mx-auto max-w-[1240px] space-y-10 px-4 py-6 sm:px-6">
        <Section id="tokens" title="Tokens" doc="Colours are CSS variables with a light and a dark value (styles.css, ds.css). Series colours keep their order on every chart, so a series keeps its colour wherever it appears. Agent states match desk-phone lamps. Type is Inter, Arabic is Noto Sans Arabic and tool calls JetBrains Mono, all bundled with the console; numbers use tabular figures.">
          <Card className="grid gap-5 p-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="space-y-2">
              <h3 className="text-[12px] font-semibold text-muted-fg">Meaning</h3>
              <Swatch name="Primary" value="hsl(var(--primary))" text="actions, links, selection" />
              <Swatch name="AI" value="hsl(var(--ai))" text="AI agents, copilot, tools" />
              <Swatch name="Success" value="hsl(var(--success))" text="on target, resolved" />
              <Swatch name="Warning" value="hsl(var(--warning))" text="at risk" />
              <Swatch name="Danger" value="hsl(var(--danger))" text="behind, failed" />
              <Swatch name="Demo data" value="hsl(var(--demo))" text="sample numbers marker" />
            </div>
            <div className="space-y-2">
              <h3 className="text-[12px] font-semibold text-muted-fg">Series (fixed order)</h3>
              {[1, 2, 3, 4, 5, 6, 7, 8].map((i) => <Swatch key={i} name={`Series ${i}`} value={`var(--series-${i})`} />)}
            </div>
            <div className="space-y-2">
              <h3 className="text-[12px] font-semibold text-muted-fg">Agent states</h3>
              {(["available", "ringing", "busy", "wrap", "away", "offline"] as const).map((s) => <Swatch key={s} name={s[0]!.toUpperCase() + s.slice(1)} value={`hsl(var(--st-${s}))`} />)}
            </div>
            <div className="space-y-2">
              <h3 className="text-[12px] font-semibold text-muted-fg">Type scale</h3>
              <p className="text-[22px] font-semibold tracking-tight">Page title 22</p>
              <p className="text-[19px] font-semibold">Screen title 19</p>
              <p className="text-[26px] font-semibold tabular tracking-tight">1,284 <span className="text-[13px] font-normal text-muted-fg">KPI 26</span></p>
              <p className="text-[13px] font-semibold">Card title 13</p>
              <p className="text-[12.5px]">Body 12.5 to 13.5</p>
              <p className="text-[10.5px] font-semibold uppercase tracking-wide text-muted-fg">Table header 10.5</p>
              <p className="lang-ar text-[14px]" lang="ar" dir="rtl">مرحباً، كيف يمكنني مساعدتك؟</p>
            </div>
          </Card>
        </Section>

        <Section id="kpi" title="KPI tile with trend" doc="One number per tile, the change against the previous period in words and colour (green when the direction is good for this metric), and an optional 12-point trend.">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <KpiTile label="Conversations today" icon={<PhoneIncoming />} value={4812} prev={4390} change={422} upIsGood spark={[30, 34, 31, 40, 44, 41, 48, 52, 50, 55, 58, 61]} />
            <KpiTile label="Resolved by AI" icon={<Bot />} value={62} unit="percent" prev={55} change={7} upIsGood spark={[48, 50, 49, 53, 55, 54, 57, 58, 60, 59, 61, 62]} />
            <KpiTile label="Average wait" icon={<Timer />} value={38} unit="seconds" prev={51} change={-13} upIsGood={false} spark={[60, 55, 58, 50, 47, 49, 44, 42, 40, 41, 39, 38]} />
            <KpiTile label="Satisfaction" icon={<Smile />} value={4.6} unit="score" prev={4.5} change={0.1} upIsGood hint="of 5, 1,204 surveys" />
          </div>
        </Section>

        <Section id="pills" title="Status pill" doc="A label with an optional dot. The words carry the meaning; the tone repeats it. Live dots pulse unless the user prefers reduced motion.">
          <Card className="flex flex-wrap items-center gap-2 p-4">
            <StatusPill tone="live" pulse>Live</StatusPill>
            <StatusPill tone="ai" icon={<Bot />}>AI agent</StatusPill>
            <StatusPill tone="success" dot>Resolved</StatusPill>
            <StatusPill tone="warning" dot>At risk</StatusPill>
            <StatusPill tone="danger" dot>Escalated</StatusPill>
            <StatusPill tone="info">WhatsApp</StatusPill>
            <StatusPill>Closed</StatusPill>
            <DemoDataPill />
          </Card>
        </Section>

        <Section id="segmented" title="Segmented control" doc="Two to five views of the same content. A radio group: one tab stop, arrow keys move and select.">
          <Card className="flex flex-wrap items-center gap-4 p-4">
            <SegmentedControl label="Period" value={range} onChange={setRange} options={[{ value: "today", label: "Today" }, { value: "7d", label: "7 days" }, { value: "30d", label: "30 days" }]} />
            <SegmentedControl label="Channel" size="sm" value={channel} onChange={setChannel} options={[{ value: "all", label: "All" }, { value: "voice", label: "Voice" }, { value: "chat", label: "Chat" }, { value: "whatsapp", label: "WhatsApp" }]} />
            <span className="text-[12px] text-muted-fg">Showing {range === "today" ? "today" : range === "7d" ? "the last 7 days" : "the last 30 days"}, {channel === "all" ? "all channels" : channel}.</span>
          </Card>
        </Section>

        <Section id="avatars" title="Avatar chip" doc="A person or an AI agent with a second line. AI agents always carry the violet bot mark; a presence dot is named for screen readers.">
          <Card className="grid gap-4 p-4 sm:grid-cols-2 lg:grid-cols-4">
            <AvatarChip name="Layla Haddad" sub="Customer support · 2 calls" status="available" />
            <AvatarChip name="Omar Siddiqui" sub="On a call 4:12" status="busy" />
            <AvatarChip name="Nora" ai sub="AI agent · Orders and returns" trailing={<StatusPill tone="ai">AI</StatusPill>} />
            <AvatarChip name="Daniel Brooks" sub="Wrap-up" status="wrap" />
          </Card>
        </Section>

        <Section id="table" title="Data table with progress cells" doc="Small-caps headers, numbers right-aligned, sortable columns announce their order. Less important columns hide on small screens; the table scrolls sideways in a labelled region.">
          <Card className="p-4">
            <DataTable caption="Queues right now" columns={queueColumns} rows={QUEUES} rowKey={(r) => r.id} initialSort={{ key: "waiting", dir: "desc" }} />
          </Card>
        </Section>

        <Section id="transcript" title="Bilingual transcript and tool calls" doc="Customer turns left, agent and AI turns right. Arabic is set right to left in its own font, with the translation under it. Tool calls show name, a short argument summary, the outcome and the time taken; never full arguments.">
          <Card className="flex flex-col gap-2.5 p-4">
            <TranscriptBubble speaker="system" text="Call from +971 50 ••• 4821 · routed to AI agent Nora · Arabic detected" />
            <TranscriptBubble speaker="customer" lang="ar" text="مرحباً، أين طلبي رقم ٤٨٢١٣؟ تأخر يومين." translation="Hello, where is my order 48213? It is two days late." time="10:41:02" />
            <ToolCallChip className="self-center" name="lookup_order" args="#48213" state="done" ms={320} system="Order system" />
            <TranscriptBubble speaker="ai" who="Nora (AI agent)" lang="ar" text="طلبك في الطريق وسيصل غداً قبل الساعة ١٢ ظهراً. هل تريد رسالة تأكيد على واتساب؟" translation="Your order is on its way and arrives tomorrow before 12 noon. Would you like a confirmation on WhatsApp?" time="10:41:05" />
            <TranscriptBubble speaker="customer" lang="ar" text="نعم من فضلك." translation="Yes please." time="10:41:09" />
            <ToolCallChip className="self-center" name="send_whatsapp" args="template: order_eta" state="needs_approval" system="WhatsApp" />
            <ToolCallChip className="self-center" name="create_ticket" args="priority: high" state="refused" />
            <TranscriptBubble speaker="agent" who="Layla Haddad" text="I've joined the call. I'll send the confirmation now." time="10:41:20" />
          </Card>
        </Section>

        <Section id="charts" title="Chart kit" doc="One y-axis, series colours in fixed order, values and labels in text colours, a legend for two or more series and a readout on hover. Every chart has a text equivalent nearby.">
          <div className="grid gap-3 lg:grid-cols-2">
            <Card className="p-4">
              <h3 className="mb-3 text-[13px] font-semibold">Stacked bars: resolved by AI and by people, per hour</h3>
              <StackedBars labels={HOURS} series={[{ key: "ai", label: "AI", values: AI, color: "var(--series-7)" }, { key: "people", label: "People", values: PEOPLE, color: seriesColor(0) }]} height={200} />
            </Card>
            <Card className="p-4">
              <h3 className="mb-3 text-[13px] font-semibold">Line and area: service level against target</h3>
              <LineArea labels={HOURS} series={[{ key: "sl", label: "Service level", values: SL, color: seriesColor(0), area: true }]} unit="percent" target={{ value: 80, label: "Target 80%" }} max={100} height={200} />
            </Card>
            <Card className="p-4">
              <h3 className="mb-3 text-[13px] font-semibold">Heatmap: busiest hours</h3>
              <Heatmap rows={DAYS} cols={HEAT_H} value={heatValue} />
            </Card>
            <Card className="p-4">
              <h3 className="mb-3 text-[13px] font-semibold">Funnel: outbound campaign</h3>
              <Funnel steps={[{ key: "d", label: "Dialled", value: 12400 }, { key: "a", label: "Answered", value: 7310 }, { key: "e", label: "Engaged", value: 4120 }, { key: "c", label: "Converted", value: 1386 }]} />
            </Card>
            <Card className="p-4">
              <h3 className="mb-3 text-[13px] font-semibold">Split bar: conversations by channel</h3>
              <SplitBar parts={[{ key: "v", label: "Voice", value: 2210, color: seriesColor(0) }, { key: "w", label: "WhatsApp", value: 1430, color: seriesColor(2) }, { key: "c", label: "Web chat", value: 812, color: seriesColor(1) }, { key: "e", label: "Email", value: 360, color: seriesColor(3) }]} />
            </Card>
            <Card className="p-4">
              <h3 className="mb-3 text-[13px] font-semibold">Ranked bars, rings and sparkline</h3>
              <div className="grid gap-4 sm:grid-cols-[1fr_auto]">
                <BarList items={[{ key: "1", label: "Order status", value: 1210 }, { key: "2", label: "Returns", value: 640 }, { key: "3", label: "Billing question", value: 512 }, { key: "4", label: "Change address", value: 238 }]} />
                <div className="flex items-start gap-4">
                  <Ring value={62} label="AI resolved" color="var(--series-7)" />
                  <Ring value={86} label="Service level" />
                </div>
              </div>
              <div className="mt-3 flex items-center gap-3 text-[12px] text-muted-fg"><Headphones className="h-3.5 w-3.5" aria-hidden />Calls, last 12 hours <Sparkline values={[12, 18, 15, 22, 30, 28, 35, 31, 26, 29, 33, 36]} className="h-6 w-32" /></div>
            </Card>
          </div>
        </Section>
      </main>
    </div>
  );
}
