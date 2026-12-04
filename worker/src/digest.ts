/**
 * The digest service-api records on an ephemeral execution (`parameters_digest`): sha256, in hex,
 * of the canonical JSON of the action's parameters, keys sorted at every depth. service-api computes
 * it with `safe-stable-stringify` (main-service-api `src/lib/parametersDigest.js`); the same library
 * here keeps the two byte for byte. Absent parameters digest as `{}`, as there.
 */
import { createHash } from "node:crypto";
import stringify from "safe-stable-stringify";

export function parametersDigest(parameters: unknown): string {
  return createHash("sha256")
    .update(stringify(parameters ?? {}) ?? "")
    .digest("hex");
}
