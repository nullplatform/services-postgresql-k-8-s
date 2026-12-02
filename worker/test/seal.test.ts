import { describe, expect, test } from "bun:test";
import { CommandError } from "../src/protocol";
import { checkReplyKey, createReplyKey, openSealed, seal } from "../src/seal";

// The shared test vector of sealed results v1 (generated with node:crypto): the plugin, the S3
// worker and this worker must all reproduce it byte for byte.
const VECTOR = {
  clientPrivateKey: Buffer.alloc(32, 0x11),
  workerPrivateKey: Buffer.alloc(32, 0x22),
  iv: Buffer.alloc(12, 0x33),
  actionId: "0b661fa7-b995-4010-9a60-5861ac957ba4",
  plaintext: '{"ok":true,"data":{"rows":[[1,"a"]],"columns":[{"name":"id","type":"int4"}]}}',
  replyKey: "e06Qm75__kTEZaIgA31gjuNYl9Me-XLwf3SJLLD3PxM",
  sealed: {
    v: 1,
    epk: "D6poTtKIZ7l_Smot7l34zpdOdrcBjj8iocTPJnhXDyA",
    iv: "MzMzMzMzMzMzMzMz",
    ct: "WkdIyOgeikrGciwTO0GSuE9HhANGSTSzONfMx050_kH1dROP5P15JLAD-2XqogLcArMphF7xbqFFG0Vf2PyisIKMIvUMuJrJsKw3-i0__W6Bxxilqum6UdGrvI9u",
  },
};

const refusal = (work: () => unknown): CommandError => {
  try {
    work();
  } catch (error) {
    if (error instanceof CommandError) return error;
    throw error;
  }
  throw new Error("expected a CommandError");
};

describe("sealed results v1", () => {
  test("reproduces the shared test vector byte for byte", () => {
    expect(createReplyKey(VECTOR.clientPrivateKey).replyKey).toBe(VECTOR.replyKey);
    const payload = JSON.parse(VECTOR.plaintext);
    expect(JSON.stringify(payload)).toBe(VECTOR.plaintext);
    expect(seal(VECTOR.replyKey, VECTOR.actionId, payload, { workerPrivateKey: VECTOR.workerPrivateKey, iv: VECTOR.iv })).toEqual(VECTOR.sealed as never);
    expect(openSealed(VECTOR.sealed as never, VECTOR.clientPrivateKey, VECTOR.actionId)).toEqual(payload);
  });

  test("a round trip with fresh keys: only the requester's key, for that action, opens it", () => {
    const client = createReplyKey();
    const payload = { ok: false as const, error: { status: 400, code: "QUERY_FAILED", message: 'relation "nope" does not exist', sqlstate: "42P01", position: 15 } };
    const sealed = seal(client.replyKey, "act-1", payload);
    expect(sealed.v).toBe(1);
    expect(sealed.epk).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(sealed.iv).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(JSON.stringify(sealed)).not.toContain("nope");
    expect(openSealed(sealed, client.privateKey, "act-1")).toEqual(payload);
    // A fresh worker key and IV per result: the same payload never seals the same way twice.
    expect(seal(client.replyKey, "act-1", payload).ct).not.toBe(sealed.ct);
    // Another key, or the same result copied onto another action, does not open.
    expect(() => openSealed(sealed, createReplyKey().privateKey, "act-1")).toThrow();
    expect(() => openSealed(sealed, client.privateKey, "act-2")).toThrow();
  });

  test("a reply key that is not 43 base64url characters of one 32-byte key is refused", () => {
    for (const replyKey of ["", "short", `${VECTOR.replyKey}A`, `${VECTOR.replyKey.slice(0, 42)}+`, `${VECTOR.replyKey.slice(0, 42)}N`]) {
      expect(refusal(() => checkReplyKey(replyKey))).toMatchObject({ status: 400, code: "BAD_REQUEST" });
      expect(refusal(() => seal(replyKey, "act-1", { ok: true, data: 1 }))).toMatchObject({ code: "BAD_REQUEST" });
    }
    expect(() => checkReplyKey(VECTOR.replyKey)).not.toThrow();
  });

  test("a low-order point (an all-zero shared secret) is refused", () => {
    // u = 0 and u = 1 are points of small order: X25519 with them is all zeros for every private key.
    const zero = Buffer.alloc(32).toString("base64url");
    const one = Buffer.concat([Buffer.from([1]), Buffer.alloc(31)]).toString("base64url");
    for (const replyKey of [zero, one]) {
      expect(refusal(() => checkReplyKey(replyKey))).toMatchObject({ status: 400, code: "BAD_REQUEST" });
      expect(refusal(() => seal(replyKey, "act-1", { ok: true, data: 1 }))).toMatchObject({ code: "BAD_REQUEST" });
    }
  });

  test("a plaintext over the cap is RESULT_TOO_LARGE, before anything is encrypted", () => {
    const { replyKey } = createReplyKey();
    const data = "x".repeat(100);
    const size = Buffer.byteLength(JSON.stringify({ ok: true, data }));
    expect(() => seal(replyKey, "act-1", { ok: true, data }, { maxBytes: size })).not.toThrow();
    expect(refusal(() => seal(replyKey, "act-1", { ok: true, data }, { maxBytes: size - 1 }))).toMatchObject({ status: 413, code: "RESULT_TOO_LARGE" });
  });
});
