export type Part = string | { at: number; forms?: Record<string, Part[]> } | "#";
const parsed = new Map<string, Part[]>();

/**
 * "{0} calls" and, for Arabic's six number forms, "{0, plural, one {مكالمة واحدة} two {مكالمتان} few {# مكالمات}
 * other {# مكالمة}}". `{1:s}` is an English plural ending ("call{1:s}"), which other languages leave out.
 */
export function parseMessage(s: string): Part[] {
  const known = parsed.get(s);
  if (known) return known;
  let i = 0;
  const read = (inForm: boolean): Part[] => {
    const out: Part[] = [];
    let text = "";
    const flush = () => { if (text) out.push(text); text = ""; };
    while (i < s.length) {
      if (inForm && s[i] === "}") break;
      if (inForm && s[i] === "#") { flush(); out.push("#"); i++; continue; }
      const m = /^\{(\d+)(:s)?\}/.exec(s.slice(i, i + 8));
      if (m) { flush(); out.push({ at: Number(m[1]) }); i += m[0].length; continue; }
      const p = /^\{(\d+), plural,\s*/.exec(s.slice(i, i + 24));
      if (p) {
        flush();
        i += p[0].length;
        const forms: Record<string, Part[]> = {};
        while (i < s.length && s[i] !== "}") {
          const f = /^\s*(=\d+|zero|one|two|few|many|other)\s*\{/.exec(s.slice(i));
          if (!f) throw new Error(`bad plural in ${s}`);
          i += f[0].length;
          forms[f[1]!] = read(true);
          i++;
          while (s[i] === " ") i++;
        }
        i++;
        out.push({ at: Number(p[1]), forms });
        continue;
      }
      text += s[i++];
    }
    flush();
    return out;
  };
  const parts = read(false);
  parsed.set(s, parts);
  return parts;
}
