/**
 * The digest an ephemeral action's execute delivery carries (`parameters_digest`): sha256, in hex, of
 * the canonical JSON of the action's parameters, keys sorted at every depth. service-api computes it
 * with `safe-stable-stringify`; the same library here keeps the two byte for byte. The worker
 * computes it over the parameters exactly as `GET /link/{id}/action/{id}` returns them. Absent
 * parameters digest as `{}`.
 */
import { createHash } from "node:crypto";
import stringify from "safe-stable-stringify";

export function parametersDigest(parameters: unknown): string {
  return createHash("sha256")
    .update(stringify(parameters ?? {}) ?? "")
    .digest("hex");
}
