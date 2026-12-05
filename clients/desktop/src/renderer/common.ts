/** Helpers shared by the app's own pages. `window.zenDesktop` comes from the preload. */
interface ZenDesktop {
  invoke<T = unknown>(channel: string, ...args: unknown[]): Promise<T>;
  onRing(fn: (call: unknown) => void): void;
}

export const desktop = (window as unknown as { zenDesktop: ZenDesktop }).zenDesktop;

export const $ = (id: string) => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el;
};

export const show = (id: string, on: boolean) => $(id).classList.toggle("hidden", !on);

/** Disables a button and shows a spinner until the returned function is called. */
export function busy(btn: HTMLButtonElement, label: string): () => void {
  const old = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = `<span class="spinner"></span> ${label}`;
  return () => {
    btn.disabled = false;
    btn.innerHTML = old;
  };
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: Array<Node | string>): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  Object.assign(e, props);
  for (const c of children) e.append(c);
  return e;
}
