import { parseCsv } from "../lib/csv.js";
import * as genesys from "./genesys.js";
import { FORMATS, FileError, emptySource, type FileInfo, type InputFile, type Source, type Vendor } from "./model.js";
import * as threecx from "./threecx.js";

/** Reads one or more export files of the same system into one `Source`. Throws FileError with the file's name. */
export function readFiles(files: InputFile[]): { source: Source; files: FileInfo[] } {
  const infos: FileInfo[] = [];
  let all: Source | null = null;
  for (const f of files) {
    let r: { format: string; source: Source };
    try {
      r = readOne(f);
    } catch (e) {
      if (e instanceof FileError) throw new FileError(`${f.name}: ${e.message}`);
      throw e;
    }
    if (all && all.vendor !== r.source.vendor) throw new FileError("These files come from two different systems: move one system at a time");
    all = merge(all ?? emptySource(r.source.vendor), r.source);
    infos.push({ name: f.name, format: r.format, label: FORMATS.find((x) => x.id === r.format)!.label });
  }
  const source = all ?? emptySource("3cx" as Vendor);
  if (source.vendor === "3cx") threecx.settleNumbers(source); else genesys.settlePeople(source);
  return { source, files: infos };
}

function readOne(f: InputFile): { format: string; source: Source } {
  const body = f.content.replace(/^\uFEFF/, "").trim();
  if (!body) throw new FileError("It is empty");
  if (body.startsWith("PK")) throw new FileError("It is a zip or Excel file. Unpack it, or save the sheet as CSV first");
  if (body.startsWith("{") || body.startsWith("[")) {
    let v: unknown;
    try { v = JSON.parse(body); } catch { throw new FileError("It looks like JSON but can't be read"); }
    if (genesys.isTerraform(v)) return { format: "genesys_tf_json", source: genesys.readTerraform(v) };
    if (threecx.isThreeCxJson(v)) return { format: "3cx_api_json", source: threecx.readJson(v) };
    throw new FileError("It isn't a 3CX or Genesys export we know");
  }
  if (body.startsWith("<")) throw new FileError("XML files, such as a 3CX backup, can't be read. Export the users as CSV and the rest as JSON");
  const line = body.split(/\r?\n/, 1)[0]!;
  const delimiter = (line.match(/;/g)?.length ?? 0) > (line.match(/,/g)?.length ?? 0) ? ";" : line.includes("\t") && !line.includes(",") ? "\t" : ",";
  const header = parseCsv(line, delimiter)[0] ?? [];
  if (threecx.isThreeCxCsv(header)) return { format: "3cx_users_csv", source: threecx.readCsv(body, delimiter) };
  if (genesys.isPeopleCsv(header)) return { format: "genesys_people_csv", source: genesys.readPeopleCsv(body, delimiter) };
  if (/^\s*inboundCall\s*:/m.test(body)) {
    const v = genesys.readYaml(body);
    if (genesys.isArchitect(v)) return { format: "genesys_flow_yaml", source: genesys.readArchitect(v, f.name) };
  }
  if (/^(inboundShortMessage|inboundEmail|inQueueCall|outboundCall|workflow|bot|digitalBot)\w*\s*:/m.test(body)) throw new FileError("Only inbound call flows can be moved");
  throw new FileError("It isn't a 3CX or Genesys export we know");
}

/** The first file that describes an item wins; later files only fill in what is missing. */
function merge(a: Source, b: Source): Source {
  const fill = <T extends { key: string; warnings: string[] }>(xs: T[], ys: T[], blend: (x: T, y: T) => void) => {
    const at = new Map(xs.map((x) => [x.key, x]));
    for (const y of ys) {
      const x = at.get(y.key);
      if (!x) { xs.push(y); at.set(y.key, y); continue; }
      for (const [k, v] of Object.entries(y)) if ((x as Record<string, unknown>)[k] === undefined || (x as Record<string, unknown>)[k] === "") (x as Record<string, unknown>)[k] = v;
      blend(x, y);
    }
  };
  fill(a.people, b.people, () => {});
  fill(a.queues, b.queues, (x, y) => { x.members = [...new Set([...x.members, ...y.members])]; });
  fill(a.groups, b.groups, () => {});
  fill(a.menus, b.menus, () => {});
  a.numbers = [...new Set([...a.numbers, ...b.numbers])].slice(0, 500);
  a.notes = [...new Set([...a.notes, ...b.notes])];
  return a;
}
