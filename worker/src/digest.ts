/**
 * The two digests an ephemeral action's execution is checked with.
 *
 * `parameters_digest`, in the execute delivery: sha256, in hex, of the canonical JSON of the action's
 * parameters, keys sorted at every depth. service-api computes it with `safe-stable-stringify`; the
 * same library here keeps the two byte for byte. The worker computes it over the parameters exactly
 * as `GET /link/{id}/action/{id}` returns them. Absent parameters digest as `{}`.
 *
 * `results.reply_key_sha256`, on the action: sha256, in lowercase hex, of the UTF-8 bytes of the
 * reply key exactly as the execute call received it (its 43 characters, not the 32 bytes they
 * encode). service-api stores it when the execute call moves the action to `in_progress`, which
 * binds the reply key to the action.
 */
import { createHash } from "node:crypto";
import stringify from "safe-stable-stringify";

export function parametersDigest(parameters: unknown): string {
  return createHash("sha256")
    .update(stringify(parameters ?? {}) ?? "")
    .digest("hex");
}

export function replyKeyDigest(replyKey: string): string {
  return createHash("sha256").update(replyKey, "utf8").digest("hex");
}
