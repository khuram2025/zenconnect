/**
 * Lays the console out from the right for Arabic without a second set of styles: "left" and "right" in every rule
 * (Tailwind's ml-4, text-left, left-0 as well as our own CSS) become the start and end of the reading direction.
 * In English the result is the same as before. A rule keeps its physical sides when the selector says so
 * (`left-1/2`, used to centre something), or when it carries the comment "physical" in its body.
 */
const SIDES = { left: "start", right: "end" };
const NAMES = {
  "margin-left": "margin-inline-start", "margin-right": "margin-inline-end",
  "padding-left": "padding-inline-start", "padding-right": "padding-inline-end",
  left: "inset-inline-start", right: "inset-inline-end",
  "border-top-left-radius": "border-start-start-radius", "border-top-right-radius": "border-start-end-radius",
  "border-bottom-left-radius": "border-end-start-radius", "border-bottom-right-radius": "border-end-end-radius",
  "scroll-margin-left": "scroll-margin-inline-start", "scroll-margin-right": "scroll-margin-inline-end",
  "scroll-padding-left": "scroll-padding-inline-start", "scroll-padding-right": "scroll-padding-inline-end",
};
for (const s of ["left", "right"]) for (const p of ["", "-width", "-style", "-color"]) NAMES[`border-${s}${p}`] = `border-inline-${SIDES[s]}${p}`;

const list = (v) => v.trim().match(/(?:[^\s(]|\((?:[^()]|\([^()]*\))*\))+/g) ?? [];

module.exports = () => ({
  postcssPlugin: "zc-logical-css",
  OnceExit(root, { Declaration }) {
    root.walkRules((rule) => {
      if (/left-1\\?\/2|right-1\\?\/2/.test(rule.selector) || rule.parent?.name === "keyframes") return;
      if (rule.some((n) => n.type === "comment" && n.text.trim() === "physical")) return;
      rule.each((d) => {
        if (d.type !== "decl") return;
        if (NAMES[d.prop]) d.prop = NAMES[d.prop];
        else if ((d.prop === "text-align" || d.prop === "float" || d.prop === "clear") && SIDES[d.value]) d.value = (d.prop === "text-align" ? "" : "inline-") + SIDES[d.value];
        else if (d.prop === "margin" || d.prop === "padding" || d.prop === "inset") {
          // margin: 0 4px 0 12px
          const v = list(d.value);
          if (v.length !== 4 || v[1] === v[3]) return;
          const name = (s) => (d.prop === "inset" ? `inset-${s}` : `${d.prop}-${s}`);
          d.replaceWith(...[["block-start", v[0]], ["inline-end", v[1]], ["block-end", v[2]], ["inline-start", v[3]]].map(([s, value]) => new Declaration({ prop: name(s), value, important: d.important, source: d.source })));
        } else if (d.prop === "border-radius" && !d.value.includes("/")) {
          const v = list(d.value);
          if (v.length < 2 || (v.length === 4 && v[0] === v[1] && v[2] === v[3])) return;
          const [a, b, c = a, e = b] = v;
          if (a === b && c === e) return;
          d.replaceWith(...[["start-start", a], ["start-end", b], ["end-end", c], ["end-start", e]].map(([s, value]) => new Declaration({ prop: `border-${s}-radius`, value, important: d.important, source: d.source })));
        }
      });
    });
  },
});
module.exports.postcss = true;
