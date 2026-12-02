import { z } from "zod";
import { badRequest } from "./problem.js";

/** Parses a body with zod and turns failures into an RFC 9457 field-error problem. */
export function parse<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const r = schema.safeParse(input ?? {});
  if (r.success) return r.data;
  throw badRequest(
    "Check the highlighted fields",
    r.error.issues.map((i) => ({ field: i.path.join(".") || "_", message: i.message })),
  );
}

export { z };
