import { td } from "@/i18n";
import { Card } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/misc";
import { GUIDES, PAGES, taskById, type HelpTask } from "@/help/content";

/** The guides for administrators, supervisors and agents (build plan P6-14), from the same text as page help. */
export function HelpPage() {
  return (
    <div className="mx-auto max-w-4xl">
      <PageHeader title="Help" description="Step-by-step guides for administrators, supervisors and agents, and for planning shifts. Press ? on any page for that page's help." />
      <nav aria-label="Guides" className="mb-6 flex flex-wrap gap-2">
        {GUIDES.map((g) => <a key={g.id} href={`#guide-${g.id}`} className="rounded-lg border border-border bg-card px-3 py-1.5 text-[13px] font-medium hover:bg-muted">{g.title}</a>)}
      </nav>
      <div className="space-y-6">
        {GUIDES.map((g) => (
          <Card key={g.id}>
            <section id={`guide-${g.id}`} aria-labelledby={`guide-${g.id}-title`} className="p-6" data-testid={`guide-${g.id}`}>
              <h2 id={`guide-${g.id}-title`} className="text-[18px] font-semibold tracking-tight">{td(g.title)}</h2>
              <p className="mt-1 text-[13.5px] text-muted-fg">{g.intro}</p>
              <ol className="mt-4 space-y-5">
                {g.tasks.map(taskById).filter((t): t is HelpTask => !!t).map((t, n) => (
                  <li key={t.id} id={`${g.id}-${t.id}`}>
                    <h3 className="text-[14.5px] font-semibold">{n + 1}. {td(t.title)}</h3>
                    <ol className="mt-1.5 list-decimal space-y-1 pl-5 text-[13.5px] leading-relaxed">{t.steps.map((s, i) => <li key={i}>{s}</li>)}</ol>
                    {t.check && <p className="mt-1.5 text-[12.5px] text-muted-fg"><span className="font-medium text-fg">Done when: </span>{t.check}</p>}
                  </li>
                ))}
              </ol>
              <h3 className="mt-6 text-[14.5px] font-semibold">Pages</h3>
              <dl className="mt-2 space-y-1.5 text-[13px]">
                {PAGES.filter((p) => p.audience.includes(g.id) && p.path !== "help" && p.path !== "system").map((p) => (
                  <div key={p.path}><dt className="inline font-medium">{td(p.title)}</dt> <dd className="inline text-muted-fg">({p.menu}): {p.summary}</dd></div>
                ))}
              </dl>
            </section>
          </Card>
        ))}
      </div>
    </div>
  );
}
