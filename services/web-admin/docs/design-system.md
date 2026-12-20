# Design system

Build plan task P0-02. The components every screen in the sales deck needs, in one place:

```ts
import { KpiTile, StatusPill, DataTable, ToolCallChip, StackedBars } from "@/components/ds";
```

Live gallery with demo data: **`/design-system`** on any console. It needs no sign-in and holds no real
data. Add `?theme=dark` or `?theme=light` to pick a theme without saving it.

## Tokens

Colours are CSS variables (HSL triples) with a light and a dark value:

- the base palette, agent states and series 1 to 6 are in `web/src/styles.css`;
- the deck additions are in `web/src/ds.css`: `--ai` (violet, for AI agents, the copilot and tool
  calls), `--live`, `--demo`, series 7 and 8, `--radius-card` (12 px) and `--radius-control` (8 px).

Tailwind names: `bg-ai`, `text-ai`, `bg-live`, `bg-demo`, plus the base names (`primary`, `success`,
`warning`, `danger`, `info`, `muted`, `st-available` and so on).

Rules:

- Series colours keep their order on every chart (`seriesColor(i)` or `var(--series-n)`), so a series
  keeps its colour wherever it appears. AI is series 7 (violet) next to people (series 1, blue).
- Values and labels are text colours. Colour marks identity or state and never carries meaning alone.
- Text on a 10% tint uses the lighter shade in dark mode (`dark:text-red-300` and so on). The base
  tokens are tuned for solid fills.
- Type: Inter; Arabic is Noto Sans Arabic (`.lang-ar`, `dir="rtl"`, and the sans stack); tool calls use JetBrains Mono (`.ds-mono`). All three are bundled (`@fontsource-variable/*`), so screens and screenshot checks look the same on every computer. Numbers use tabular figures
  (`tabular`). Sizes: page title 22, screen title 19, KPI 26, card title 13, body 12.5 to 13.5,
  table header 10.5 small caps.

## Components

| Component | Use it for | Notes |
|---|---|---|
| `KpiTile` | One headline number with change and trend | `upIsGood` colours the change; `spark` adds a 12-point trend |
| `StatusPill`, `DemoDataPill` | State labels: Live, AI agent, Resolved, At risk, Demo data | Words carry the meaning; `pulse` for live |
| `SegmentedControl` | 2 to 5 views of the same content | Radio group: one tab stop, arrow keys |
| `AvatarChip` | A person or AI agent with a second line | AI agents get the violet bot mark; presence dot named for screen readers |
| `DataTable` + `Column` | Queue, agent, AI-agent and campaign tables | Sortable headers with `aria-sort`; `priority` hides columns on small screens; labelled scroll region |
| `ProgressCell` | Service level, AI share, quota in a table | Prints the number; `target` adds a tick and green, amber or red |
| `TranscriptBubble` | Live and saved transcripts | Customer left, agent and AI right; right-to-left languages set RTL; `translation` under the original |
| `ToolCallChip` | AI tool calls in a transcript or timeline | Name, short argument summary, outcome in words, time; never full arguments (ADR 0023) |
| `StackedBars` | Parts of a total per time bucket (AI and people per hour) | Same as `Columns` in charts/analytics |
| `LineArea` | Trends with an optional target line | Same as `Lines` |
| `Heatmap` | Day by hour load | Each cell is labelled |
| `Funnel` | Campaign and journey steps | Prints count, share of the first step and step-to-step conversion |
| `SplitBar` | One whole split into parts (conversations by channel) | Same as `SegmentedBar` |
| `BarList`, `Ring`, `Sparkline`, `Meter`, `ThinStack`, `Legend` | Ranked lists, single percentages, small trends | |

## Checks

`e2e/design-system.e2e.ts` opens the gallery in light and dark at 320, 768 and 1440 px:

- axe-core with the WCAG 2.1 A and AA rules must find nothing;
- the page must not scroll sideways;
- a full-page screenshot is compared with the baseline in `e2e/visual/`. More than 0.2% changed
  pixels fails, and the actual image and a diff go to `e2e/visual/.actual/`.

```sh
npm run build && npm run test:design-system
UPDATE_BASELINE=1 npm run test:design-system   # after an intended visual change; review the PNGs in git
```

Baselines are taken in the Chromium that ships with the build image. A different browser build can
shift anti-aliasing: refresh them in the same environment that checks them.

New screens built to the deck should use these components. Add a component here and to the gallery
before using it on a screen.
