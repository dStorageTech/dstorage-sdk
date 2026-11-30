/**
 * @dstorage/storage — adapters/arweave.ts
 *
 * Real Arweave storage adapter.
 * Uploads encrypted blobs to the Arweave permaweb — pay once, store forever.
 *
 * ── Runtime environments ──────────────────────────────────────────────────────
 *
 *   Browser (ArConnect):
 *     const adapter = new ArweaveStorageAdapter();
 *     // Requires the ArConnect extension: https://arconnect.io
 *
 *   Node.js (JWK wallet file):
 *     const adapter = new ArweaveStorageAdapter({
 *       walletKey: JSON.parse(fs.readFileSync('wallet.json', 'utf8')),
 *     });
 *
 * ── Testnet ───────────────────────────────────────────────────────────────────
 *
 *   const adapter = new ArweaveStorageAdapter({
 *     gateway: { host: 'arweave.dev', port: 443, protocol: 'https' },
 *   });
 *
 * ── Peer dependency ───────────────────────────────────────────────────────────
 *   npm install arweave
 *
 * ── Notes ─────────────────────────────────────────────────────────────────────
 *
 *   • Arweave transactions are optimistic: a 202 response means accepted, not
 *     confirmed. Confirmation (inclusion in a block) typically takes 2–20 minutes.
 *     Set waitForConfirmation: true to block until the tx is on-chain.
 *
 *   • For large files or high-volume uploads, consider Irys (https://irys.xyz)
 *     which bundles many transactions together for cheaper and near-instant
 *     finality. An IrysStorageAdapter can be added alongside this one.
 *
 *   • storageId (txId) is PUBLIC on Arweave. Data security relies entirely on
 *     the XChaCha20-Poly1305 encryption applied by @dstorage/crypto before reaching here.
 *
 *   • retrieve()'s content-hash check only defends against a malicious gateway when
 *     called with an `expectedContentHash` anchor sourced independently of this
 *     gateway (see skipIntegrityCheck below) — @dstorage/core supplies this
 *     automatically from the on-chain reference. Without an anchor, the check falls
 *     back to a gateway-supplied tag and only catches non-adversarial corruption.
 */

import type Arweave from "arweave";
import type {
  StorageAdapterLogger,
  StorageAdapter,
  StorageProviderName,
  StorageUploadResult,
  StorageQuote,
  RetrieveOptions,
} from "../types.js";
import {
  PaymentAdapter,
  ArweavePaymentAdapter,
  ManagedPaymentAdapter,
} from "@dstorage/payment";
import type {
  PaymentNetworkName,
  SignedArweaveUpload,
  ManagedPaymentOptions,
} from "@dstorage/payment";
import { CONTENT_HASH_TAG, assertContentHash } from "./integrity.js";
import { DStorageError, assertValidLogger } from "@dstorage/crypto";
import { StorageErrorCode } from "../errors.js";

import type Transaction from "arweave/node/lib/transaction";
import type { TransactionUploader } from "arweave/node/lib/transaction-uploader";
import type { TransactionStatusResponse } from "arweave/node/transactions";

// ── Config ─────────────────────────────────────────────────────────────────────

export interface ArweaveGatewayConfig {
  host: string;
  port: number;
  protocol: "http" | "https";
  /**
   * Extra HTTP headers sent on every request to this gateway, e.g. the API key
   * of an arlocal node that requires one on its write endpoints:
   *
   *   headers: { Authorization: `Bearer ${process.env.ARLOCAL_API_KEY}` }
   *
   * Only set credentials here in server-side code — anything given to a browser
   * bundle is public.
   */
  headers?: Record<string, string>;
}

/**
 * Make every request an arweave-js client sends carry `headers` (headers the
 * request already sets win). arweave-js routes all gateway traffic — including
 * the chunked uploader's POST /tx and POST /chunk — through `api.request`, and
 * has no init option for default headers, so the method is wrapped instead.
 */
export function applyGatewayHeaders(
  arweave: Arweave,
  headers: Record<string, string> | undefined,
): Arweave {
  if (!headers || Object.keys(headers).length === 0) return arweave;
  const api = arweave.api;
  const request = api.request.bind(api);
  api.request = ((endpoint: string, init?: RequestInit) => {
    const merged = new Headers(init?.headers);
    for (const [name, value] of Object.entries(headers)) {
      if (!merged.has(name)) merged.set(name, value);
    }
    return request(endpoint, { ...init, headers: merged });
  }) as typeof api.request;
  return arweave;
}

export interface ArweaveAdapterConfig {
  /**
   * Arweave gateway to broadcast transactions to.
   * Defaults to mainnet (arweave.net:443).
   *
   * Testnet: { host: 'arweave.dev', port: 443, protocol: 'https' }
   *
   * Security: always use `protocol: 'https'` (the default) in production.
   * The SDK relies on standard OS/runtime TLS — no DNS or certificate pinning
   * is applied. Users in adversarial network environments should enforce
   * certificate pinning at the runtime level (e.g. a custom Node.js HTTPS
   * agent or a trusted corporate proxy).
   */
  gateway?: ArweaveGatewayConfig;

  /**
   * JWK wallet key for Node.js server-side usage.
   * Leave undefined in the browser — ArConnect is used automatically.
   *
   * Obtain a free wallet at https://arweave.app or generate via arweave-js:
   *   const jwk = await Arweave.init({}).wallets.generate();
   */
  walletKey?: Record<string, string>;

  /**
   * When provided, the adapter uses ManagedPaymentAdapter (remote signing)
   * instead of the default ArweavePaymentAdapter (local signing).
   */
  managedPayment?: ManagedPaymentOptions;

  /**
   * How many times to retry a failed transaction post before throwing.
   * Uses a simple linear back-off: 1 s, 2 s, 3 s…
   * Defaults to 3.
   */
  maxRetries?: number;

  /**
   * If true, poll Arweave until the transaction is confirmed (block included)
   * before returning from store(). Confirmation typically takes 2–20 minutes.
   *
   * Defaults to false (optimistic — returns as soon as the gateway accepts
   * the transaction with HTTP 200 or 202).
   */
  waitForConfirmation?: boolean;

  /**
   * Polling interval in ms while waiting for confirmation.
   * Defaults to 30_000 (30 seconds).
   */
  confirmationPollMs?: number;

  /**
   * Maximum time in ms to wait for confirmation before throwing a timeout error.
   * Defaults to 1_200_000 (20 minutes).
   */
  confirmationTimeoutMs?: number;
  /**
   * When true, skip the BLAKE3 content-hash check on retrieve.
   * By default (false) the adapter verifies retrieved bytes against a content hash.
   * The strength of that guarantee depends on the hash's source:
   *   - When retrieve() is called with `options.expectedContentHash` (as
   *     `@dstorage/core` does automatically, from the on-chain ChainReference),
   *     verification is anchored to that chain-committed value and holds even
   *     against a fully malicious/colluding gateway.
   *   - Without an anchor, the adapter falls back to the `X-Content-Hash` tag
   *     fetched from this same gateway — that only catches non-adversarial
   *     corruption in transit, since a malicious gateway controls both the tag
   *     and the bytes and can make them consistent with each other.
   * Set to true only if you trust the gateway entirely or are using an
   * Arweave node that does not expose the transaction metadata endpoint.
   */
  skipIntegrityCheck?: boolean;

  /**
   * Maximum number of bytes allowed in a single retrieve() call.
   * The adapter rejects the download before materialising the blob if the
   * Arweave transaction metadata reports a larger `data_size`, and always
   * rejects after loading if the actual byte count exceeds this value.
   * Defaults to 268_435_456 (256 MB).
   */
  maxRetrieveSizeBytes?: number;

  /**
   * Optional logger for SDK operational output.
   * Pass `logger: console` to see all output, or inject your own logger.
   * Omit to suppress all SDK log output.
   */
  logger?: StorageAdapterLogger;
}

// ── Tag names ─────────────────────────────────────────────────────────────────

// ── Defaults ───────────────────────────────────────────────────────────────────

/**
 * Arweave mainnet gateway preset.
 *
 * @example
 * new ArweaveStorageAdapter({ gateway: ARWEAVE_MAINNET })
 */
export const ARWEAVE_MAINNET: ArweaveGatewayConfig = {
  host: "arweave.net",
  port: 443,
  protocol: "https",
};

// ── Adapter ────────────────────────────────────────────────────────────────────

export class ArweaveStorageAdapter implements StorageAdapter {
  readonly name: StorageProviderName = "arweave";
  readonly providerName: string = "Arweave";
  paymentAdapter: PaymentAdapter;

  private readonly gateway: ArweaveGatewayConfig;
  private readonly maxRetries: number;
  private readonly shouldWaitForConfirm: boolean;
  private readonly confirmationPollMs: number;
  private readonly confirmationTimeoutMs: number;
  private readonly skipIntegrityCheck: boolean;
  private readonly maxRetrieveSizeBytes: number;
  protected readonly logger: StorageAdapterLogger | undefined;

  private arweaveClient: Arweave | null = null;

  constructor(config: ArweaveAdapterConfig = {}) {
    this.gateway = config.gateway ?? ARWEAVE_MAINNET;
    this.maxRetries = config.maxRetries ?? 3;
    this.shouldWaitForConfirm = config.waitForConfirmation ?? false;
    this.confirmationPollMs = config.confirmationPollMs ?? 30_000;
    this.confirmationTimeoutMs =
      config.confirmationTimeoutMs ?? 20 * 60 * 1_000;
    this.skipIntegrityCheck = config.skipIntegrityCheck ?? false;
    this.maxRetrieveSizeBytes =
      config.maxRetrieveSizeBytes ?? 256 * 1024 * 1024;
    assertValidLogger(config.logger, "ArweaveStorageAdapter");
    this.logger = config.logger;

    // When a signing server URL is provided, use the ManagedPaymentAdapter:
    // transactions are sent unsigned to the remote server, which holds a
    // funded Arweave wallet and returns the signature.
    if (config.managedPayment) {
      if (!config.managedPayment.authToken?.trim()) {
        throw new DStorageError(
          StorageErrorCode.ARWEAVE_AUTH_TOKEN_REQUIRED,
          "[dStorage/arweave] authToken is required when signingServerUrl is provided.",
        );
      }
      if (config.managedPayment.testMode && !this.supportsManagedTestMode()) {
        throw new DStorageError(
          StorageErrorCode.ARWEAVE_TEST_MODE_UNSUPPORTED,
          "[dStorage/arweave] managedPayment.testMode is only supported by ArweaveLocalStorageAdapter.",
        );
      }
      this.paymentAdapter = new ManagedPaymentAdapter({
        managedPayment: config.managedPayment,
        network: this.name as PaymentNetworkName,
        type: "storage",
        gateway: this.gateway,
        ...(config.walletKey !== undefined
          ? { walletKey: config.walletKey }
          : {}),
        ...(config.logger !== undefined ? { logger: config.logger } : {}),
      });
    } else {
      // ...otherwise use the local-signing adapter
      this.paymentAdapter = new ArweavePaymentAdapter({
        gateway: this.gateway,
        ...(config.walletKey !== undefined
          ? { walletKey: config.walletKey }
          : {}),
        ...(config.logger !== undefined ? { logger: config.logger } : {}),
      });
    }
  }

  /**
   * Whether this adapter accepts `managedPayment.testMode`. False here: test
   * mode signs with the local walletKey, which is only meant for arlocal.
   * Called from the constructor, so overrides must not depend on subclass fields.
   */
  protected supportsManagedTestMode(): boolean {
    return false;
  }

  // ── Private: lazy Arweave client ──────────────────────────────────────────────

  private async getClient(): Promise<Arweave> {
    if (this.arweaveClient) return this.arweaveClient;

    try {
      // Dynamic import — arweave-js is only bundled when this adapter is used.
      const _m = await import("arweave");
      // Vite 8/Rolldown wraps CJS modules differently: unwrap double-default if needed.
      const raw: unknown = _m.default;
      const ctor: { init(config: object): Arweave } =
        typeof (raw as { init?: unknown }).init === "function"
          ? (raw as { init(config: object): Arweave })
          : ((raw as { default?: { init(config: object): Arweave } }).default ??
            (raw as { init(config: object): Arweave }));
      const { headers, ...apiConfig } = this.gateway;
      this.arweaveClient = applyGatewayHeaders(ctor.init(apiConfig), headers);
      return this.arweaveClient;
    } catch {
      throw new DStorageError(
        StorageErrorCode.ARWEAVE_NOT_INSTALLED,
        "[dStorage/arweave] arweave package not found.\n" +
          "Install it with: npm install arweave",
      );
    }
  }

  // ── upload ─────────────────────────────────────────────────────────────────────

  async store(
    data: Uint8Array,
    metadata: Record<string, string> = {},
  ): Promise<StorageUploadResult> {
    const arweave = await this.getClient();

    // ── Sign-then-post flow ────────────────────────────────────────────────────
    // Signing is always delegated to the payment adapter:
    //   • MetaTransaction path: provideUploadData → pay → [here] consumeSignedUpload → post
    //   • Direct upload path:   [here] provideUploadData → pay → consumeSignedUpload → post
    //
    // This keeps the storage adapter agnostic about how signing happens (local
    // wallet, ArConnect, or remote signing server via ManagedPaymentAdapter).
    const arwPayment = this.paymentAdapter as ArweavePaymentAdapter;

    const quote = await this.estimateCost(data.byteLength);

    // Consume any pre-signed tx from the MetaTransaction pay() step.
    let signed: SignedArweaveUpload | null = arwPayment.consumeSignedUpload();

    if (!signed) {
      this.logger?.log(
        "dStorage/arweave",
        `Funding data storage transaction...`,
      );
      // Direct upload path — stage data and trigger signing via payment adapter.
      arwPayment.provideUploadData(data, metadata);
      await arwPayment.pay({
        network: this.name,
        dataSizeBytes: quote.dataSizeBytes,
        expiresAt: quote.expiresAt,
      });
      signed = arwPayment.consumeSignedUpload();
      if (!signed) {
        throw new DStorageError(
          StorageErrorCode.ARWEAVE_NO_SIGNED_TX,
          "[dStorage/arweave] Payment adapter did not produce a signed transaction.",
        );
      }
    }

    const { tx } = signed;
    // The signed reward is the exact fee (data txs carry no quantity).
    const arCost = arweave.ar.winstonToAr(tx.reward) as string;

    // Broadcast via chunked uploader — sends 256 KB slices to /chunk endpoint.
    // Supports transactions up to ~2 GB and retries failed slices independently.
    await this.uploadWithChunker(arweave, tx);

    const txId = tx.id as string;
    const url = `${this.gateway.protocol}://${this.gateway.host}/${txId}`;

    this.logger?.log(
      "dStorage/arweave",
      `Uploaded → txId: ${txId}  cost: ${arCost} AR`,
    );

    // Optional: block until the transaction is included in a block.
    if (this.shouldWaitForConfirm) {
      this.logger?.log(
        "dStorage/arweave",
        "Waiting for on-chain confirmation…",
      );
      await this.pollUntilConfirmed(arweave, txId);
    }

    return {
      id: txId,
      provider: this.name,
      cost: { ...quote, amount: arCost },
      url,
      uploadedAt: Date.now(),
      ...(signed.signTxId !== undefined
        ? { paymentSignTxId: signed.signTxId }
        : {}),
    };
  }

  // ── retrieve ───────────────────────────────────────────────────────────────────

  async retrieve(
    id: string,
    options?: RetrieveOptions,
  ): Promise<{ bytes: Uint8Array; tags: Record<string, string> }> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(id)) {
      throw new DStorageError(
        StorageErrorCode.ARWEAVE_INVALID_TX_ID,
        `[dStorage/arweave] Invalid transaction ID — expected 43 base64url characters: "${id.slice(0, 60)}${id.length > 60 ? "…" : ""}"`,
      );
    }
    const arweave = await this.getClient();

    // ── Pre-fetch transaction metadata ────────────────────────────────────────
    // Done before downloading data so we can (a) reject oversized blobs before
    // they materialise in memory, (b) grab the X-Content-Hash tag for integrity
    // verification and (c) know the exact data size to expect. Only the header
    // is fetched: transactions.get() would also download the data.
    let storedHash: string | undefined;
    let expectedSize: number | undefined;
    const tags: Record<string, string> = {};
    if (!this.skipIntegrityCheck) {
      try {
        const header = await arweave.api.get(`tx/${id}`);
        if (header.status !== 200) {
          throw new Error(
            header.status === 202
              ? "transaction is still pending"
              : `HTTP ${header.status}`,
          );
        }
        const tx = arweave.transactions.fromRaw(header.data as object);

        // Size guard — reject before materialising a potentially huge blob.
        const dataSize = parseInt(tx.data_size ?? "0", 10);
        if (!isNaN(dataSize)) expectedSize = dataSize;
        if (!isNaN(dataSize) && dataSize > this.maxRetrieveSizeBytes) {
          throw new DStorageError(
            StorageErrorCode.ARWEAVE_TX_TOO_LARGE,
            `[dStorage/arweave] Transaction data_size (${dataSize} bytes) exceeds ` +
              `the configured limit of ${this.maxRetrieveSizeBytes} bytes for txId: ${id}.`,
          );
        }

        for (const tag of tx.tags) {
          const name = tag.get("name", { decode: true, string: true });
          const value = tag.get("value", { decode: true, string: true });
          tags[name] = value;
          if (name === CONTENT_HASH_TAG) storedHash = value;
        }
      } catch (err) {
        if ((err as Error).message.startsWith("[dStorage/arweave]")) throw err;
        throw new DStorageError(
          StorageErrorCode.ARWEAVE_TX_METADATA_FAILED,
          `[dStorage/arweave] Could not fetch transaction metadata for txId: ${id} (${(err as Error).message}) — ` +
            "content hash cannot be verified. " +
            "Set skipIntegrityCheck: true to bypass integrity checking for fully trusted gateways.",
          { cause: err },
        );
      }
    }

    // ── Download data ─────────────────────────────────────────────────────────
    const bytes = await this.downloadData(arweave, id, expectedSize);

    if (!bytes || (bytes.byteLength === 0 && expectedSize !== 0)) {
      throw new DStorageError(
        StorageErrorCode.ARWEAVE_NO_DATA_RETURNED,
        `[dStorage/arweave] No data returned for txId: ${id}\n` +
          "The transaction may still be pending, or its data may not have propagated to " +
          "the gateway yet — this can take a few minutes after it is mined.\n" +
          `Check status at: https://viewblock.io/arweave/tx/${id}`,
      );
    }

    // Post-load size guard — defense-in-depth and covers the skipIntegrityCheck path.
    if (bytes.byteLength > this.maxRetrieveSizeBytes) {
      throw new DStorageError(
        StorageErrorCode.ARWEAVE_SIZE_MISMATCH,
        `[dStorage/arweave] Downloaded ${bytes.byteLength} bytes for txId: ${id}, ` +
          `which exceeds the configured limit of ${this.maxRetrieveSizeBytes} bytes.`,
      );
    }

    // ── Content hash verification ─────────────────────────────────────────────
    // Prefer a chain-anchored expectedContentHash (independent of this gateway) over
    // the gateway-supplied X-Content-Hash tag — a gateway that controls both the bytes
    // and the tag could otherwise fabricate an internally-consistent pair.
    if (!this.skipIntegrityCheck) {
      const anchorHash = options?.expectedContentHash;
      if (!anchorHash && !storedHash) {
        throw new DStorageError(
          StorageErrorCode.ARWEAVE_HASH_TAG_MISSING,
          `[dStorage/arweave] Cannot verify content integrity for txId: ${id} — ` +
            `no expectedContentHash anchor was provided and the ${CONTENT_HASH_TAG} tag was not found.\n` +
            "Set skipIntegrityCheck: true to bypass integrity checking for fully trusted gateways.",
        );
      }
      await assertContentHash(id, bytes, anchorHash ?? storedHash!, "arweave");
    }

    this.logger?.log("dStorage/arweave", `Retrieved txId: ${id}`);
    return { bytes, tags };
  }

  /**
   * Download a transaction's data.
   *
   * Tries the gateway's /raw/{id} first: it serves the exact data bytes as soon
   * as the tx is mined, whereas the chunks getData() reads can take minutes to
   * hours to propagate after mining — and getData()'s own fallback (/{id}) can
   * answer with an empty body in the meantime. A /raw response is only used when
   * its length matches the tx header's data_size (when known).
   *
   * Falls back to getData() for gateways without /raw (e.g. arlocal).
   */
  private async downloadData(
    arweave: Arweave,
    id: string,
    expectedSize: number | undefined,
  ): Promise<Uint8Array | undefined> {
    try {
      const resp = await arweave.api.get(`raw/${id}`, {
        responseType: "arraybuffer",
      });
      if (resp.status === 200 && resp.data instanceof ArrayBuffer) {
        const bytes = new Uint8Array(resp.data);
        if (
          expectedSize === undefined
            ? bytes.byteLength > 0
            : bytes.byteLength === expectedSize
        ) {
          return bytes;
        }
      }
    } catch {
      // Fall through to getData().
    }

    this.logger?.log(
      "dStorage/arweave",
      `Gateway /raw/${id} unavailable — falling back to chunked download`,
    );
    try {
      const raw = await arweave.transactions.getData(id, {
        decode: true,
        string: false,
      });
      return raw ? (raw as Uint8Array) : undefined;
    } catch (err) {
      throw new DStorageError(
        StorageErrorCode.ARWEAVE_GET_DATA_FAILED,
        `[dStorage/arweave] Failed to download data for txId: ${id} — ${String(err)}`,
        { cause: err },
      );
    }
  }

  // ── estimateCost ───────────────────────────────────────────────────────────────

  async estimateCost(dataSizeBytes: number): Promise<StorageQuote> {
    const arweave = await this.getClient();
    const winstons = await arweave.transactions.getPrice(dataSizeBytes);
    return {
      token: "AR",
      amount: arweave.ar.winstonToAr(winstons as string) as string,
      provider: this.name,
      dataSizeBytes,
      expiresAt: Date.now() + 5 * 60_000,
    };
  }

  // ── Private: chunked uploader ─────────────────────────────────────────────────

  /**
   * Upload a signed transaction using arweave-js getUploader().
   *
   * getUploader() sends just the tx header to /tx, then streams each 256 KB
   * data slice to the /chunk endpoint. This avoids the ~12 MB HTTP body limit
   * of transactions.post() and supports arbitrarily large transactions.
   *
   * Failed slices are retried individually up to maxRetries times with linear
   * back-off, so a transient network error won't restart the entire upload.
   */
  private async uploadWithChunker(
    arweave: Arweave,
    tx: Transaction,
  ): Promise<void> {
    this.logger?.log(
      "dStorage/arweave",
      `Posting tx id=${tx.id} owner=${tx.owner.slice(0, 16)}… data_size=${tx.data_size} reward=${tx.reward}`,
    );

    let uploader: TransactionUploader | undefined;
    try {
      uploader = await arweave.transactions.getUploader(tx);
    } catch (err) {
      const { protocol, host, port } = this.gateway;
      const gwUrl = `${protocol}://${host}:${port}`;
      try {
        const diagResp = await fetch(`${gwUrl}/tx/${tx.id}`, {
          ...(this.gateway.headers ? { headers: this.gateway.headers } : {}),
        });
        const diagBody = await diagResp.text();
        this.logger?.warn(
          "dStorage/arweave",
          `gateway GET /tx/${tx.id} → HTTP ${diagResp.status} — ${diagBody}`,
        );
      } catch {
        /* ignore diagnostic failures */
      }
      throw new DStorageError(
        StorageErrorCode.ARWEAVE_UPLOADER_INIT_FAILED,
        `[dStorage/arweave] Failed to initialise transaction uploader: ${err}`,
        { cause: err },
      );
    }

    let chunkAttempt = 0;

    while (!uploader.isComplete) {
      try {
        await uploader.uploadChunk();
        chunkAttempt = 0; // reset per-chunk retry count on success
        if (uploader.totalChunks > 1) {
          this.logger?.log(
            "dStorage/arweave",
            `Uploading: ${uploader.pctComplete}% (${uploader.uploadedChunks}/${uploader.totalChunks} network chunks)`,
          );
        }
      } catch (err) {
        chunkAttempt++;
        const status = uploader.lastResponseStatus ?? "n/a";
        const body = uploader.lastResponseError || String(err);
        this.logger?.warn(
          "dStorage/arweave",
          `chunk upload failed — HTTP ${status} — ${body}`,
        );
        if (chunkAttempt >= this.maxRetries) {
          throw new DStorageError(
            StorageErrorCode.ARWEAVE_CHUNK_UPLOAD_FAILED,
            `[dStorage/arweave] Chunk upload failed after ${this.maxRetries} attempts — HTTP ${status}: ${body}`,
            { cause: err },
          );
        }
        this.logger?.warn(
          "dStorage/arweave",
          `Chunk upload failed (attempt ${chunkAttempt}/${this.maxRetries}), retrying in ${chunkAttempt}s…`,
        );
        await sleep(1_000 * chunkAttempt);
      }
    }
  }

  // ── Private: confirmation polling ─────────────────────────────────────────────

  private async pollUntilConfirmed(
    arweave: Arweave,
    txId: string,
  ): Promise<void> {
    const deadline = Date.now() + this.confirmationTimeoutMs;

    while (Date.now() < deadline) {
      await sleep(this.confirmationPollMs);

      const status: TransactionStatusResponse =
        await arweave.transactions.getStatus(txId);

      if (status.status === 200) {
        const block = status.confirmed?.block_height;
        this.logger?.log(
          "dStorage/arweave",
          `Confirmed: ${txId}${block !== undefined ? ` (block ${block})` : ""}`,
        );
        return;
      }

      const remaining = Math.round((deadline - Date.now()) / 1_000);
      this.logger?.log(
        "dStorage/arweave",
        `Still pending (HTTP ${status.status}) — retrying in ${this.confirmationPollMs / 1_000}s… (timeout in ${remaining}s)`,
      );
    }

    throw new DStorageError(
      StorageErrorCode.ARWEAVE_CONFIRM_TIMEOUT,
      `[dStorage/arweave] Confirmation timeout for txId: ${txId}.\n` +
        "The transaction may still be processed eventually — track it at:\n" +
        `  https://viewblock.io/arweave/tx/${txId}`,
    );
  }
}

// ── Helpers ────────────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
