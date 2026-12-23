import { createHash, timingSafeEqual } from "crypto";
import type { Request } from "express";

/**
 * Access control for webhook subscriptions.
 *
 * Reading a subscription, reading its delivery log and deleting it need proof
 * of having made it. The proof is the secret given when it was created, sent as
 * `Authorization: Bearer <secret>`.
 *
 * The person who creates the subscription chooses the secret, so it can hold
 * spaces and letters outside ASCII. Two rules follow from that:
 *
 *  - The header is read as UTF-8. Node hands a header over with one character
 *    per byte, so the bytes are taken back and decoded.
 *  - White space around the secret is not compared. HTTP removes it from the
 *    end of a header, so a secret read from a file with a line break at the end
 *    could never match otherwise.
 */
export function presentedSecret(req: Request): string | null {
  // Node keeps the first Authorization header when a request carries several.
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const match = /^Bearer +(.+)$/i.exec(header);
  if (!match) return null;
  const secret = Buffer.from(match[1], "latin1").toString("utf8").trim();
  return secret === "" ? null : secret;
}

function digest(secret: string): Buffer {
  return createHash("sha256").update(secret.trim(), "utf8").digest();
}

// Compared against when there is no subscription, so a lookup for an id that
// does not exist does the same work as one with the wrong secret.
const ABSENT_DIGEST = digest("absent");

/**
 * Constant-time check of a presented secret against the stored one.
 *
 * Both are hashed first: the digests always have the same length, so the
 * length of the stored secret does not show in the time either.
 */
export function secretMatches(presented: string, stored: string | null | undefined): boolean {
  const known = typeof stored === "string";
  const equal = timingSafeEqual(digest(presented), known ? digest(stored) : ABSENT_DIGEST);
  return equal && known;
}
