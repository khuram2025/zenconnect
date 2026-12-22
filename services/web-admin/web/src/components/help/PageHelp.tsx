import { td } from "@/i18n";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Link, useLocation } from "react-router-dom";
import { CircleHelp } from "lucide-react";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { helpFor, taskById, type HelpTask } from "@/help/content";

// Pages that fill the screen with a composer at the bottom (Team chat) show Help in their own header instead of the
// corner, where the button would cover the send button. They call useInlineHelp(); the ? key works the same.
const inline = { n: 0, subs: new Set<() => void>() };
const emitInline = () => inline.subs.forEach((f) => f());
const subscribeInline = (f: () => void) => {
  inline.subs.add(f);
  return () => void inline.subs.delete(f);
};
const OPEN_EVENT = "zc:open-page-help";

/** Hides the corner Help button while the calling page is shown; returns a function that opens the page's help. */
export function useInlineHelp(): () => void {
  useEffect(() => {
    inline.n++;
    emitInline();
    return () => {
      inline.n--;
      emitInline();
    };
  }, []);
  return () => window.dispatchEvent(new Event(OPEN_EVENT));
}

/**
 * Help on every page (build plan P6-14): a Help button in the corner and the ? key open the help for the page
 * you are on, with its tasks step by step and a link to the full guides. Rendered by the company's route gate,
 * so every company page has it without touching the shared shell. base is the company prefix ("" on an appliance).
 */
export function PageHelp({ base }: { base: string }) {
  const loc = useLocation();
  const [open, setOpen] = useState(false);
  const path = loc.pathname.startsWith(base) ? loc.pathname.slice(base.length) : loc.pathname;
  const help = helpFor(path);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "?" || e.metaKey || e.ctrlKey || e.altKey) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable)) return;
      e.preventDefault();
      setOpen(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => setOpen(false), [loc.pathname]);
  useEffect(() => {
    const onOpen = () => setOpen(true);
    window.addEventListener(OPEN_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_EVENT, onOpen);
  }, []);
  const inlineShown = useSyncExternalStore(subscribeInline, () => inline.n > 0);

  const tasks = (help?.tasks ?? []).map(taskById).filter((t): t is HelpTask => !!t);
  return (
    <>
      {!inlineShown && (
        <button type="button" data-testid="help-button" onClick={() => setOpen(true)} aria-keyshortcuts="?"
          className="fixed bottom-4 right-4 z-40 inline-flex h-9 items-center gap-1.5 rounded-full border border-border bg-card px-3 text-[13px] font-medium text-fg shadow-pop hover:bg-muted print:hidden">
          <CircleHelp className="h-4 w-4 text-primary" aria-hidden />Help
        </button>
      )}
      <Dialog open={open} onOpenChange={setOpen} wide
        title={help ? `${td(help.title)}: help` : "Help"}
        description={help ? help.summary : "There is no help for this page yet. The guides cover every task."}
        footer={<>
          <Button variant="secondary" onClick={() => setOpen(false)}>Close</Button>
          <Link to={`${base}/help`} className="inline-flex h-9 items-center rounded-lg bg-primary px-3.5 text-[14px] font-medium text-primary-fg hover:bg-primary/90">All guides</Link>
        </>}>
        <div className="space-y-5 text-[13.5px]" data-testid="page-help">
          {help && <p className="text-[12.5px] text-muted-fg">In the menu: {help.menu}</p>}
          {tasks.map((t) => (
            <section key={t.id} aria-labelledby={`help-${t.id}`}>
              <h3 id={`help-${t.id}`} className="text-[14px] font-semibold">{td(t.title)}</h3>
              <ol className="mt-1.5 list-decimal space-y-1 pl-5 leading-relaxed">
                {t.steps.map((s, i) => <li key={i}>{s}</li>)}
              </ol>
              {t.check && <p className="mt-1.5 text-[12.5px] text-muted-fg"><span className="font-medium text-fg">Done when: </span>{t.check}</p>}
            </section>
          ))}
          {!!help?.tips?.length && (
            <section aria-labelledby="help-tips">
              <h3 id="help-tips" className="text-[14px] font-semibold">Tips</h3>
              <ul className="mt-1.5 list-disc space-y-1 pl-5 leading-relaxed">{help.tips.map((s, i) => <li key={i}>{s}</li>)}</ul>
            </section>
          )}
          <p className="text-[12.5px] text-muted-fg">Press ? on any page to open its help.</p>
        </div>
      </Dialog>
    </>
  );
}
