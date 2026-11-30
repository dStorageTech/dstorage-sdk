/**
 * The storage upload's managed payment id (StorageUploadResult.paymentSignTxId)
 * is handed to the chain write as linkedPaymentTxId, so a managed Midnight
 * payment can link to it and have its service fee waived.
 */
import { describe, it, expect, vi } from "vitest";
import { DStorage } from "../dStorage.js";
import { MockStorageAdapter } from "@dstorage/storage";
import { MidnightSimulatorChainAdapter } from "@dstorage/chain";
import { PasswordEncryptionAdapter } from "@dstorage/encryption";

const enc = (s: string) => new TextEncoder().encode(s);

async function setup(paymentSignTxId: string | undefined) {
  const storage = new MockStorageAdapter();
  const chain = new MidnightSimulatorChainAdapter();
  const originalStore = storage.store.bind(storage);
  vi.spyOn(storage, "store").mockImplementation(async (data, metadata) => {
    const result = await originalStore(data, metadata);
    return paymentSignTxId !== undefined
      ? { ...result, paymentSignTxId }
      : result;
  });
  const writeSpy = vi.spyOn(chain, "writeReference");
  const updateSpy = vi.spyOn(chain, "updateReference");
  const ds = new DStorage({
    storageAdapters: [storage],
    chainAdapters: [chain],
    encryptionAdapters: [
      new PasswordEncryptionAdapter({
        password: "dstorage-test-passphrase-v1!",
        salt: `linked_${Math.random().toString(36).slice(2)}`,
        params: { N: 32768, r: 8, p: 1 },
      }),
    ],
  });
  await ds.init();
  return { ds, writeSpy, updateSpy };
}

describe("linked storage payment → chain write", () => {
  it("store() passes the storage payment id to writeReference", async () => {
    const { ds, writeSpy } = await setup("storage-sign-id");
    await ds.store(enc("hello"));
    expect(writeSpy.mock.calls[0]?.[0]).toMatchObject({
      linkedPaymentTxId: "storage-sign-id",
    });
  });

  it("update() passes the new upload's payment id to updateReference", async () => {
    const { ds, updateSpy } = await setup("storage-sign-id");
    const { chainRefId } = await ds.store(enc("v1"));
    await ds.update(chainRefId!, enc("v2"));
    expect(updateSpy.mock.calls[0]?.[1]).toMatchObject({
      linkedPaymentTxId: "storage-sign-id",
    });
  });

  it("no link when the storage upload wasn't paid through the managed server", async () => {
    const { ds, writeSpy } = await setup(undefined);
    await ds.store(enc("hello"));
    expect(writeSpy.mock.calls[0]?.[0]).not.toHaveProperty("linkedPaymentTxId");
  });
});
