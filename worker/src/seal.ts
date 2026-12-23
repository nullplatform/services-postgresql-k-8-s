/**
 * Sealed results, v1: a read action's result is encrypted to a key only the browser tab that asked
 * for it holds, so what service-api keeps on the action (readable by anyone with
 * `service:action:read` on the link, and copied wherever actions are copied) is ciphertext.
 *
 * The plugin makes a fresh X25519 key pair and sends its public key as `reply_key` (base64url, no
 * padding): for a durable read, one per action, as its parameter; for a sync read, one per
 * execute call, in the call's `execution_input` (syncAction.ts). Per result the worker:
 *
 *   (sk_w, pk_w) = a fresh X25519 key pair
 *   shared       = X25519(sk_w, reply_key)                     an all-zero secret is refused
 *   key          = HKDF-SHA256(ikm = shared, salt = pk_w || pk_c, info = "np-link-action-sealed/v1:" + action_id, 32 bytes)
 *   iv           = 12 random bytes
 *   ct           = AES-256-GCM(key, iv, UTF-8(JSON.stringify(payload)), aad = UTF-8(action_id)) || 16-byte tag
 *   sealed       = { v: 1, epk: b64url(pk_w), iv: b64url(iv), ct: b64url(ct) }
 *
 * `payload` is `{ ok: true, data }` or `{ ok: false, error: { status, code, message, sqlstate?, position? } }`.
 * The plugin, the S3 worker and this worker implement the same format; test/seal.test.ts holds the
 * shared test vector. Bun's node:crypto passes it, so no other library is needed.
 */
import { type KeyObject, createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from "node:crypto";
import { CommandError, REPLY_KEY } from "./protocol";

export const SEALED_VERSION = 1;
/** The most bytes of plaintext one sealed result holds: base64url makes it ~683 KiB, under service-api's 1 MiB body. */
export const SEALED_MAX_BYTES = 524_288;
const INFO_PREFIX = "np-link-action-sealed/v1:";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface Sealed {
  v: typeof SEALED_VERSION;
  epk: string;
  iv: string;
  ct: string;
}

/** What a sealed result holds. Only the requester reads it, so a refusal keeps the database's own words. */
export type SealedPayload = { ok: true; data: unknown } | { ok: false; error: { status: number; code: string; message: string; sqlstate?: string; position?: number } };

export interface SealOptions {
  /** TESTS ONLY: the worker's private key and the IV, fixed to reproduce the test vector. */
  workerPrivateKey?: Uint8Array;
  iv?: Uint8Array;
  /** The most bytes of plaintext (SEALED_MAX_BYTES). */
  maxBytes?: number;
}

// DER headers of an X25519 key (RFC 8410): node:crypto imports and exports raw keys through them.
const PKCS8_X25519 = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_X25519 = Buffer.from("302a300506032b656e032100", "hex");

const privateKeyOf = (raw: Uint8Array): KeyObject => createPrivateKey({ key: Buffer.concat([PKCS8_X25519, raw]), format: "der", type: "pkcs8" });
const rawPublicKey = (key: KeyObject): Buffer => (createPublicKey(key).export({ format: "der", type: "spki" }) as Buffer).subarray(SPKI_X25519.length);

const badReplyKey = () => new CommandError("reply_key is not a usable X25519 public key", 400, "BAD_REQUEST");

/** The 32 bytes of a reply key in its one canonical spelling; anything else is refused. */
function replyKeyBytes(replyKey: string): Buffer {
  if (!REPLY_KEY.test(replyKey)) throw badReplyKey();
  const bytes = Buffer.from(replyKey, "base64url");
  if (bytes.length !== KEY_BYTES || bytes.toString("base64url") !== replyKey) throw badReplyKey();
  return bytes;
}

/** X25519 between our private key and the peer's raw public key; a low-order peer (all-zero secret) is refused. */
function agree(privateKey: KeyObject, peer: Buffer): Buffer {
  let shared: Buffer;
  try {
    shared = diffieHellman({ privateKey, publicKey: createPublicKey({ key: Buffer.concat([SPKI_X25519, peer]), format: "der", type: "spki" }) });
  } catch {
    // OpenSSL/BoringSSL refuse to derive an all-zero secret themselves.
    throw badReplyKey();
  }
  if (shared.every((byte) => byte === 0)) throw badReplyKey();
  return shared;
}

/**
 * Refuses a reply key no result could be sealed to (malformed, or a low-order point), so the action
 * is refused before it is claimed rather than after its work is done.
 */
export function checkReplyKey(replyKey: string): void {
  agree(generateKeyPairSync("x25519").privateKey, replyKeyBytes(replyKey));
}

const keyFor = (shared: Buffer, workerPublic: Buffer, clientPublic: Buffer, actionId: string): Buffer =>
  Buffer.from(hkdfSync("sha256", shared, Buffer.concat([workerPublic, clientPublic]), Buffer.from(`${INFO_PREFIX}${actionId}`, "utf8"), KEY_BYTES));

/**
 * Seals `payload` for the holder of `replyKey`, bound to `actionId` (in the key and as AAD), so a
 * sealed result copied onto another action does not open. A plaintext over `maxBytes` is refused
 * (RESULT_TOO_LARGE) before anything is encrypted.
 */
export function seal(replyKey: string, actionId: string, payload: SealedPayload, { workerPrivateKey, iv = randomBytes(IV_BYTES), maxBytes = SEALED_MAX_BYTES }: SealOptions = {}): Sealed {
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  if (plaintext.length > maxBytes) throw new CommandError(`the result takes ${plaintext.length} bytes, more than the ${maxBytes} one action may keep`, 413, "RESULT_TOO_LARGE");
  if (iv.length !== IV_BYTES) throw new Error(`the IV must be ${IV_BYTES} bytes`);
  const clientPublic = replyKeyBytes(replyKey);
  const workerKey = workerPrivateKey ? privateKeyOf(workerPrivateKey) : generateKeyPairSync("x25519").privateKey;
  const workerPublic = rawPublicKey(workerKey);
  const key = keyFor(agree(workerKey, clientPublic), workerPublic, clientPublic, actionId);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(actionId, "utf8"));
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return { v: SEALED_VERSION, epk: workerPublic.toString("base64url"), iv: Buffer.from(iv).toString("base64url"), ct: ct.toString("base64url") };
}

/** A key pair as the plugin makes one: the raw private key, and its public key as a reply key. */
export function createReplyKey(privateKey: Uint8Array = randomBytes(KEY_BYTES)): { privateKey: Uint8Array; replyKey: string } {
  return { privateKey, replyKey: rawPublicKey(privateKeyOf(privateKey)).toString("base64url") };
}

/**
 * Opens a sealed result with the requester's private key: what the plugin does, here for the tests
 * and the development runner. Throws when the result was not sealed to that key for that action.
 */
export function openSealed(sealed: Sealed, privateKey: Uint8Array, actionId: string): SealedPayload {
  if (sealed.v !== SEALED_VERSION) throw new Error(`unknown sealed version ${String(sealed.v)}`);
  const clientKey = privateKeyOf(privateKey);
  const clientPublic = rawPublicKey(clientKey);
  const workerPublic = Buffer.from(sealed.epk, "base64url");
  const key = keyFor(agree(clientKey, workerPublic), workerPublic, clientPublic, actionId);
  const body = Buffer.from(sealed.ct, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64url"));
  decipher.setAAD(Buffer.from(actionId, "utf8"));
  decipher.setAuthTag(body.subarray(body.length - TAG_BYTES));
  const plaintext = Buffer.concat([decipher.update(body.subarray(0, body.length - TAG_BYTES)), decipher.final()]);
  return JSON.parse(plaintext.toString("utf8")) as SealedPayload;
}
