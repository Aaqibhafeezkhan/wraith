import type { Response } from "express";
import type { ZodTypeAny } from "zod";

type ValidationIssue = { message: string; path?: ReadonlyArray<PropertyKey> };

/** Does `message` contain `name` as a whole word? `limit` is not in "unlimited". */
function namesParameter(message: string, name: string): boolean {
  if (name === "") return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`).test(message);
}

/**
 * The text of a validation problem, with the name of the parameter in front.
 *
 * Most messages come from the schemas and say only what is wrong ("Must be
 * <= 200"). A caller who sent several parameters then has to guess which one
 * was refused. A nested path is joined with dots: `filter.min_amount`.
 *
 * Left as it is when there is no path, and when the message already names the
 * parameter ("maxRows must be >= 1"), so the name is not said twice. Only the
 * name is added, never the value the caller sent.
 */
function describeIssue(issue: ValidationIssue): string {
  // String(), because Zod allows a symbol in a path and join() throws on one.
  const path = (issue.path ?? []).map((part) => String(part));
  if (path.length === 0) return issue.message;

  const name = path.join(".");
  const last = path[path.length - 1];
  if (namesParameter(issue.message, name) || namesParameter(issue.message, last)) {
    return issue.message;
  }
  return `${name}: ${issue.message}`;
}

export function sendValidationError(res: Response, error: { issues: ReadonlyArray<ValidationIssue> }): void {
  const first = error.issues[0];
  const message = first ? describeIssue(first) : "Invalid request";
  res.status(400).json({ error: message, code: "invalid_request" });
}

export function parseOr400<T extends ZodTypeAny>(
  schema: T,
  input: unknown,
  res: Response,
): import("zod").infer<T> | null {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    sendValidationError(res, parsed.error);
    return null;
  }
  return parsed.data;
}
