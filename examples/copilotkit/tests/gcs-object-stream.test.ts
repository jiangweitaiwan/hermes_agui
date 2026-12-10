import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";
import { GoogleAuth } from "google-auth-library";
import { GcsGraphObjects } from "../server/graph/objects";

afterEach(() => vi.restoreAllMocks());
test("GCS reads the SDK Node stream and verifies its immutable receipt", async () => {
  const bytes = Buffer.from("synthetic graph source");
  const stream = Readable.from([bytes.subarray(0, 5), bytes.subarray(5)]);
  vi.spyOn(GoogleAuth.prototype, "getClient").mockResolvedValue({ request: async () => ({ data: stream }) } as any);
  const object = { key: "sources/test.md", generation: "1", size: bytes.length,
    hash: createHash("sha256").update(bytes).digest("hex") };
  expect(await new GcsGraphObjects("test-bucket").read(object)).toEqual(bytes);
  expect(stream.destroyed).toBe(true);
});
test("GCS cancels a Node stream exceeding the recorded object size", async () => {
  const stream = Readable.from([Buffer.from("too large")]);
  vi.spyOn(GoogleAuth.prototype, "getClient").mockResolvedValue({ request: async () => ({ data: stream }) } as any);
  await expect(new GcsGraphObjects("test-bucket").read({ key: "sources/test.md", generation: "1", size: 1,
    hash: "unused" })).rejects.toThrow("Invalid Graph object size");
  expect(stream.destroyed).toBe(true);
});
