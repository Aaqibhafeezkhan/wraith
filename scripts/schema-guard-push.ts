/**
 * Push the pull request's schema the way a deploy does (#389).
 *
 * This is the second half of the schema-guard CI job: the base schema has
 * been pushed to a scratch Postgres and every table seeded, and now the
 * PR's schema goes onto that inhabited database with the same command and
 * flags the service uses at startup — `pushSchema()` from
 * `src/schemaGuard.ts`, no `--accept-data-loss` — including its one
 * exception: a refusal whose every warning is an added unique constraint
 * is retried with consent, decided by `onlyAddsUniqueConstraints`, the
 * same function the service calls, not a copy of its rule.
 *
 * A refusal fails the job and Prisma's warnings go to the job summary, so
 * the author sees which change production would have refused without
 * opening the log. Nothing here needs a secret: the database is the
 * workflow's scratch service container.
 */
import { appendFileSync } from "fs";
import { onlyAddsUniqueConstraints, pushSchema } from "../src/schemaGuard";

/** Markdown for the job summary: the refusal, with Prisma's own warnings. */
export function refusalSummary(output: string): string {
  // A code fence inside the output would end the block early; Prisma does
  // not emit one today, and the summary must stay readable if it ever does.
  const safe = output.replace(/```/g, "``\\`");
  return [
    "## Schema guard: this change would stop the service from starting",
    "",
    "Pushing this pull request's `prisma/schema.prisma` onto a database built",
    "from the base branch and seeded with rows was refused — the same refusal",
    "production would hit on deploy, where the service exits rather than",
    "apply a destructive change. Prisma's warnings:",
    "",
    "```",
    safe.trim(),
    "```",
    "",
    "Make the change additive (a new table, or a column that is nullable or",
    "has a default), or split it: add the new shape first, backfill, and drop",
    "the old shape in a later change once nothing reads it. See",
    "`CONTRIBUTING.md` for the rule.",
    "",
  ].join("\n");
}

function writeSummary(markdown: string): void {
  const path = process.env.GITHUB_STEP_SUMMARY;
  if (path) appendFileSync(path, markdown);
}

function main(): void {
  const first = pushSchema();
  if (first.ok) {
    console.log("[schema-guard] PR schema applies cleanly over the seeded base schema");
    return;
  }

  if (onlyAddsUniqueConstraints(first.output)) {
    // The service's one exception, for the service's reason: adding a unique
    // constraint is not data loss, the index either builds or fails on a
    // duplicate. Over the seeded duplicates it will fail here if real data
    // would make it fail there.
    console.log("[schema-guard] only added unique constraints; retrying with consent, as startup does");
    const retry = pushSchema("--accept-data-loss");
    if (retry.ok) {
      console.log("[schema-guard] PR schema applies cleanly over the seeded base schema");
      return;
    }
    writeSummary(refusalSummary(retry.output));
    console.error("[schema-guard] added unique constraint failed over seeded rows");
    process.exit(1);
  }

  writeSummary(refusalSummary(first.output));
  console.error("[schema-guard] PR schema was refused over the seeded base schema");
  process.exit(1);
}

if (require.main === module) {
  main();
}
