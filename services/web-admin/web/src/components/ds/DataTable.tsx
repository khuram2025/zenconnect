import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { cn } from "@/lib/cn";

/**
 * Data table (deck: queue, agent and AI-agent tables). Small caps headers, hairline rows, numbers
 * right-aligned in tabular figures. Sortable columns are buttons with aria-sort; the scroller is a
 * labelled, focusable region so keyboard users can scroll wide tables on small screens. Columns with
 * `priority: 2` hide under 768 px, `priority: 3` under 1024 px.
 */
export interface Column<R> {
  key: string;
  header: ReactNode;
  cell: (row: R) => ReactNode;
  /** Value to sort by; omit for an unsortable column. */
  sort?: (row: R) => number | string | null;
  align?: "left" | "right" | "center";
  width?: string;
  priority?: 1 | 2 | 3;
}

const HIDE = { 1: "", 2: "hidden md:table-cell", 3: "hidden lg:table-cell" } as const;

export function DataTable<R>({ columns, rows, rowKey, caption, initialSort, empty = "Nothing to show", onRowClick, dense, className }: {
  columns: Array<Column<R>>; rows: R[]; rowKey: (r: R) => string; caption: string;
  initialSort?: { key: string; dir: "asc" | "desc" }; empty?: ReactNode; onRowClick?: (r: R) => void; dense?: boolean; className?: string;
}) {
  const [sort, setSort] = useState(initialSort);
  const sorted = useMemo(() => {
    const col = sort && columns.find((c) => c.key === sort.key);
    if (!col?.sort) return rows;
    const get = col.sort;
    const dir = sort!.dir === "asc" ? 1 : -1;
    return [...rows].sort((a, b) => {
      const x = get(a), y = get(b);
      if (x === y) return 0;
      if (x === null) return 1;
      if (y === null) return -1;
      return (x < y ? -1 : 1) * dir;
    });
  }, [rows, columns, sort]);
  const pad = dense ? "py-1.5" : "py-2";
  return (
    <div role="region" aria-label={caption} tabIndex={0} className={cn("scroll-thin w-full overflow-x-auto rounded-md focus-visible:outline-offset-0", className)}>
      <table className="w-full border-collapse text-[12.5px]">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr>
            {columns.map((c) => {
              const on = sort?.key === c.key;
              const ariaSort = on ? (sort!.dir === "asc" ? "ascending" : "descending") : c.sort ? "none" : undefined;
              const Icon = on ? (sort!.dir === "asc" ? ArrowUp : ArrowDown) : ArrowUpDown;
              return (
                <th key={c.key} scope="col" aria-sort={ariaSort} style={{ width: c.width }}
                  className={cn("whitespace-nowrap border-b border-border pb-1.5 pr-3 text-left text-[10.5px] font-semibold uppercase tracking-wide text-muted-fg last:pr-0",
                    c.align === "right" && "text-right", c.align === "center" && "text-center", HIDE[c.priority ?? 1])}>
                  {c.sort ? (
                    <button type="button" className={cn("inline-flex items-center gap-1 uppercase hover:text-fg", c.align === "right" && "flex-row-reverse")}
                      onClick={() => setSort(on ? { key: c.key, dir: sort!.dir === "asc" ? "desc" : "asc" } : { key: c.key, dir: "desc" })}>
                      {c.header}<Icon className={cn("h-3 w-3", !on && "opacity-40")} aria-hidden />
                    </button>
                  ) : c.header}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {sorted.length === 0 ? (
            <tr><td colSpan={columns.length} className="py-8 text-center text-muted-fg">{empty}</td></tr>
          ) : sorted.map((r) => (
            <tr key={rowKey(r)} onClick={onRowClick ? () => onRowClick(r) : undefined}
              className={cn("border-b border-border/60 last:border-0", onRowClick && "cursor-pointer hover:bg-muted/60")}>
              {columns.map((c) => (
                <td key={c.key} className={cn(pad, "whitespace-nowrap pr-3 align-middle last:pr-0", c.align === "right" && "text-right tabular", c.align === "center" && "text-center", HIDE[c.priority ?? 1])}>
                  {c.cell(r)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
