// These say nothing about what failed, so the action is named alongside them.
const GENERIC_ERRORS = ["internal error", "not found", "unauthorized", "forbidden"];

/** The error for a failed Worker request: the server's own text when it sent
 *  one, else `fallback`, which must name the action. */
export async function serverError(res: Response, fallback: string): Promise<Error> {
  // null: the body is empty or not JSON
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
  const text = body?.error;
  if (typeof text !== "string" || !text) return new Error(fallback);
  return new Error(GENERIC_ERRORS.includes(text) ? `${fallback} (${text})` : text);
}
