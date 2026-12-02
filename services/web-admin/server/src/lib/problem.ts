// RFC 9457 problem details (ADR 0003 §4).
export interface FieldError { field: string; message: string }

export class Problem extends Error {
  constructor(
    public status: number,
    public code: string,
    public title: string,
    public detail?: string,
    public errors?: FieldError[],
  ) {
    super(detail ?? title);
  }

  body() {
    return {
      type: `https://zenconnect.dev/errors/${this.code}`,
      title: this.title,
      status: this.status,
      code: this.code,
      ...(this.detail ? { detail: this.detail } : {}),
      ...(this.errors ? { errors: this.errors } : {}),
    };
  }
}

export const badRequest = (detail: string, errors?: FieldError[]) =>
  new Problem(422, "validation_failed", "Some fields need attention", detail, errors);
export const unauthorized = () => new Problem(401, "unauthenticated", "Sign in required");
export const forbidden = (detail = "You do not have access to this") =>
  new Problem(403, "forbidden", "Forbidden", detail);
export const notFound = (what = "Resource") => new Problem(404, "not_found", `${what} not found`);
export const conflict = (code: string, detail: string) => new Problem(409, code, "Conflict", detail);

/** Maps PostgreSQL errors to problems so constraint violations never leak as 500s. */
export function fromPg(e: unknown): Problem | null {
  const err = e as { code?: string; constraint?: string; message?: string };
  switch (err?.code) {
    case "23505":
      return conflict(
        err.constraint ? `${err.constraint.replace(/_key$/, "")}_exists` : "already_exists",
        "A record with these details already exists",
      );
    case "23514":
    case "22023":
    case "22P02":
      return badRequest(err.message ?? "Invalid value");
    case "23503":
      return badRequest("A referenced record does not exist");
    case "42501":
      return forbidden();
    case "P0002":
      return notFound();
    default:
      return null;
  }
}
