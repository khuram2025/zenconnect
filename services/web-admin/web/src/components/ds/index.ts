// ZenConnect design system (build plan P0-02). One import for every screen built to the deck:
//   import { KpiTile, StatusPill, DataTable, ... } from "@/components/ds";
// Docs: services/web-admin/docs/design-system.md; live gallery at /design-system.
export { StatusPill, DemoDataPill, type PillTone } from "./StatusPill";
export { ProgressCell } from "./ProgressCell";
export { SegmentedControl, type Segment } from "./SegmentedControl";
export { ToolCallChip, type ToolCallState } from "./ToolCallChip";
export { AvatarChip } from "./AvatarChip";
export { TranscriptBubble, type Speaker } from "./TranscriptBubble";
export { DataTable, type Column } from "./DataTable";
export { Funnel, type FunnelStep } from "./Funnel";
export { Ring } from "./Ring";
// Chart kit pieces that already existed for the Analytics page, re-exported under one name.
export {
  KpiTile, Sparkline, Delta, Legend, Columns as StackedBars, Lines as LineArea, Heatmap,
  SegmentedBar as SplitBar, BarList, Meter, ThinStack, compact, color as seriesColor,
  type StackSeries, type LineSeries, type Part, type BarItem,
} from "@/components/charts/analytics";
export { formatValue } from "@/components/charts/SeriesChart";
