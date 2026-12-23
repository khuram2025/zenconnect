/** The Arabic catalogue: one file per part of the console, so people working on different parts do not collide. */
const files = import.meta.glob<Record<string, string>>("./*.json", { eager: true, import: "default" });
const all: Record<string, string> = {};
for (const f of Object.values(files)) Object.assign(all, f);
export default all;
/** What the server says (sentences with {0} in them are matched as patterns). */
export const server = Object.keys(files["./server.json"] ?? {});
