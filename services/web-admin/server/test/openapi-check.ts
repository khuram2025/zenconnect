type Json = Record<string, any>;

/** Checks a value against the subset of JSON Schema the public spec uses; returns the first problem. */
export function check(spec: Json, schema: Json, v: unknown, path = "$"): string | null {
  if (schema.$ref) return check(spec, schema.$ref.replace(/^#\//, "").split("/").reduce((o: Json, k: string) => o[k], spec), v, path);
  for (const part of schema.allOf ?? []) {
    const e = check(spec, part, v, path);
    if (e) return e;
  }
  const types: string[] = schema.type ? (Array.isArray(schema.type) ? schema.type : [schema.type]) : [];
  const actual = v === null ? "null" : Array.isArray(v) ? "array" : typeof v === "number" && Number.isInteger(v) ? "integer" : typeof v;
  if (types.length && !types.some((t) => t === actual || (t === "number" && actual === "integer"))) return `${path}: ${actual} is not ${types.join("|")}`;
  if (schema.enum && !schema.enum.includes(v)) return `${path}: ${String(v)} not in enum`;
  if (schema.const !== undefined && schema.const !== v) return `${path}: not ${schema.const}`;
  if (actual === "object") {
    for (const r of schema.required ?? []) if (!(r in (v as Json))) return `${path}.${r}: missing`;
    for (const [k, s] of Object.entries(schema.properties ?? {})) {
      if (k in (v as Json)) { const e = check(spec, s as Json, (v as Json)[k], `${path}.${k}`); if (e) return e; }
    }
    if (schema.additionalProperties === false) {
      for (const k of Object.keys(v as Json)) if (!(k in (schema.properties ?? {}))) return `${path}.${k}: not in schema`;
    }
  }
  if (actual === "array" && schema.items) {
    for (let i = 0; i < (v as unknown[]).length; i++) { const e = check(spec, schema.items, (v as unknown[])[i], `${path}[${i}]`); if (e) return e; }
  }
  return null;
}

/** The documented schema for an answer: operation by method and path, then status and content type. */
export function responseSchema(spec: Json, method: string, path: string, status: number): Json | null {
  const op = spec.paths[path]?.[method];
  if (!op) throw new Error(`${method} ${path} is not in openapi-public.json`);
  let r = op.responses[String(status)];
  if (!r) throw new Error(`${method} ${path} answered ${status}, which openapi-public.json does not list`);
  if (r.$ref) r = r.$ref.replace(/^#\//, "").split("/").reduce((o: Json, k: string) => o[k], spec);
  const c = r.content?.["application/json"] ?? r.content?.["application/problem+json"];
  return c?.schema ?? null;
}

/** The first thing about an answer that differs from the published document, or null. */
export function checkAnswer(spec: Json, method: string, path: string, status: number, body: unknown): string | null {
  const schema = responseSchema(spec, method, path, status);
  return schema ? check(spec, schema, body) : null;
}
