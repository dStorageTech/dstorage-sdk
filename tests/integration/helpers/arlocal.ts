import { ARWEAVE_LOCAL, ArweaveLocalStorageAdapter } from "@dstorage/storage";
import type { ArweaveGatewayConfig } from "@dstorage/storage";

/**
 * Check whether arlocal is reachable at the given URL.
 * Returns true if the server responds, false otherwise.
 */
export async function checkArlocal(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(3_000) });
    return res.ok || res.status < 500;
  } catch {
    return false;
  }
}

/**
 * Create an ArweaveLocalStorageAdapter backed by a fresh test wallet.
 * Mines an initial block so the wallet is funded and ready.
 */
export async function createStorageAdapter(url?: string): Promise<{
  adapter: ArweaveLocalStorageAdapter;
  address: string;
}> {
  // An arlocal started with ARLOCAL_API_KEY requires it on /mint, /mine, /tx and /chunk.
  const apiKey = process.env["ARLOCAL_API_KEY"];
  const gateway = url ? parseGateway(url) : { ...ARWEAVE_LOCAL };
  const { adapter, address } =
    await ArweaveLocalStorageAdapter.createWithTestWallet(
      url || apiKey
        ? {
            gateway: apiKey
              ? { ...gateway, headers: { Authorization: `Bearer ${apiKey}` } }
              : gateway,
          }
        : undefined,
    );
  // Mine a block so the mint transaction is confirmed before any test uploads.
  await adapter.testnet.mine();
  return { adapter, address };
}

// ── Internal helpers ───────────────────────────────────────────────────────────

function parseGateway(url: string): ArweaveGatewayConfig {
  const parsed = new URL(url);
  return {
    host: parsed.hostname,
    port: parseInt(
      parsed.port || (parsed.protocol === "https:" ? "443" : "80"),
    ),
    protocol: parsed.protocol === "https:" ? "https" : "http",
  };
}
