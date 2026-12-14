import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureWalletSdk } from "@/config";
import type { XcpProvider } from "@/provider/types";
import { WALLET_CONNECTED_STORAGE_KEY, WalletSession } from "@/session";

const ADDR = "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq";
const OTHER = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
const PUBKEY = "02" + "ab".repeat(32);

type Handler = (method: string, params?: unknown[]) => unknown;

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
}

function fakeProvider(handler: Handler) {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const calls: string[] = [];
  const provider: XcpProvider = {
    request: async ({ method, params }) => {
      calls.push(method);
      return handler(method, params);
    },
    on: (event, fn) => {
      listeners.set(event, (listeners.get(event) ?? new Set()).add(fn));
    },
    removeListener: (event, fn) => {
      listeners.get(event)?.delete(fn);
    },
  };
  const emit = (event: string, ...args: unknown[]) => {
    for (const fn of listeners.get(event) ?? []) fn(...args);
  };
  return { provider, calls, emit };
}

const connected =
  (address = ADDR): Handler =>
  (method) => {
    switch (method) {
      case "xcp_requestAccounts":
        return { accounts: [address], proof: null };
      case "xcp_accounts":
        return [address];
      case "xcp_getAddresses":
        return { active: { address, publicKey: PUBKEY, type: "p2wpkh" } };
      case "xcp_disconnect":
        return null;
      case "xcp_signMessage":
        return "sig";
      default:
        throw new Error(`unexpected ${method}`);
    }
  };

const flush = () => new Promise((r) => setTimeout(r, 0));

let storage: ReturnType<typeof memoryStorage>;
beforeEach(() => {
  storage = memoryStorage();
  configureWalletSdk({ storage });
});
afterEach(() => {
  configureWalletSdk({ storage: null });
});

describe("ready state", () => {
  it("starts detecting, then reports not_installed with no provider and no discovery", () => {
    const session = new WalletSession();
    expect(session.getState().readyState).toBe("detecting");
    session.start();
    expect(session.getState()).toMatchObject({ readyState: "not_installed", connectAction: "install" });
    session.stop();
  });

  it("reports disconnected with a provider and nothing stored", () => {
    const session = new WalletSession({ provider: fakeProvider(connected()).provider });
    session.start();
    expect(session.getState().readyState).toBe("disconnected");
    expect(session.getState().customProvider).toBe(true);
    session.stop();
  });
});

describe("connect and disconnect", () => {
  it("adopts the account, stores it, resolves the key, and notifies", async () => {
    const onConnected = vi.fn();
    const session = new WalletSession({
      provider: fakeProvider(connected()).provider,
      events: { onConnected },
    });
    session.start();
    await session.connect();
    const state = session.getState();
    expect(state.readyState).toBe("connected");
    expect(state.address).toBe(ADDR);
    expect(state.activeAddress).toBe(ADDR);
    expect(state.publicKey).toBe(PUBKEY);
    expect(state.addressAccess.kind).toBe("single");
    expect(storage.getItem(WALLET_CONNECTED_STORAGE_KEY)).toBe(ADDR);
    expect(onConnected).toHaveBeenCalledWith(ADDR);
    await session.disconnect();
    expect(session.getState().readyState).toBe("disconnected");
    expect(session.getState().address).toBeNull();
    expect(storage.getItem(WALLET_CONNECTED_STORAGE_KEY)).toBeNull();
    session.stop();
  });

  it("surfaces a rejection as a coded error and a message, and notifies", async () => {
    const onRejected = vi.fn();
    const { provider } = fakeProvider((method) => {
      if (method === "xcp_requestAccounts") throw Object.assign(new Error("User rejected"), { code: 4001 });
      return [];
    });
    const session = new WalletSession({ provider, events: { onRejected } });
    session.start();
    await session.connect();
    expect(session.getState().readyState).toBe("disconnected");
    expect(session.getState().lastError?.code).toBe("user_rejected");
    expect(session.getState().connectError).toBe("Transaction cancelled");
    expect(onRejected).toHaveBeenCalled();
    session.stop();
  });

  it("reports wallet_missing when nothing is there to connect to", async () => {
    const onMissing = vi.fn();
    const session = new WalletSession({ events: { onMissing } });
    session.start();
    await session.connect();
    expect(session.getState().lastError?.code).toBe("wallet_missing");
    expect(onMissing).toHaveBeenCalled();
    session.stop();
  });
});

describe("restore and reconcile", () => {
  it("restores a stored address optimistically before the wallet answers", () => {
    storage.setItem(WALLET_CONNECTED_STORAGE_KEY, ADDR);
    const session = new WalletSession({ provider: fakeProvider(connected()).provider });
    session.start();
    expect(session.getState().readyState).toBe("connected");
    expect(session.getState().address).toBe(ADDR);
    session.stop();
  });

  it("follows an accountsChanged event, and treats the empty one as a lock that keeps the identity", async () => {
    const wallet = fakeProvider(connected());
    const session = new WalletSession({ provider: wallet.provider });
    session.start();
    await session.connect();
    wallet.emit("accountsChanged", []);
    expect(session.getState().readyState).toBe("locked");
    expect(session.getState().address).toBe(ADDR);
    wallet.emit("accountsChanged", [ADDR]);
    expect(session.getState().readyState).toBe("connected");
    wallet.emit("accountsChanged", [OTHER]);
    expect(session.getState().activeAddress).toBe(OTHER);
    expect(session.getState().proofStatus).toBe("unverified");
    session.stop();
  });

  it("never demotes on an empty poll answer: a cold worker is not a lock", async () => {
    let unlocked = true;
    const wallet = fakeProvider((method) =>
      method === "xcp_accounts" && !unlocked ? [] : connected()(method),
    );
    const session = new WalletSession({ provider: wallet.provider, reconcileMs: 5 });
    session.start();
    await session.connect();
    unlocked = false;
    await new Promise((r) => setTimeout(r, 20));
    expect(session.getState().readyState).toBe("connected");
    session.stop();
  });

  it("clears the session on the provider's disconnect event", async () => {
    const wallet = fakeProvider(connected());
    const session = new WalletSession({ provider: wallet.provider });
    session.start();
    await session.connect();
    wallet.emit("disconnect");
    expect(session.getState().readyState).toBe("disconnected");
    expect(storage.getItem(WALLET_CONNECTED_STORAGE_KEY)).toBeNull();
    session.stop();
  });

  it("adopts a session another tab stored, and drops one another tab cleared", async () => {
    let onChange: ((value: string | null) => void) | null = null;
    const wallet = fakeProvider((method) => {
      if (method === "xcp_accounts") return [];
      if (method === "xcp_getAddresses") throw Object.assign(new Error("Unauthorized"), { code: 4100 });
      return connected()(method);
    });
    const session = new WalletSession({
      provider: wallet.provider,
      subscribeStorage: (_key, cb) => {
        onChange = cb;
        return () => {};
      },
    });
    session.start();
    onChange!(ADDR);
    expect(session.getState().readyState).toBe("connected");
    expect(session.getState().address).toBe(ADDR);
    await flush();
    expect(wallet.calls).toEqual(["xcp_accounts"]);
    onChange!(null);
    expect(session.getState().readyState).toBe("disconnected");
    session.stop();
  });

  it("never calls xcp_getAddresses on restore when xcp_accounts is empty (revoked or locked)", async () => {
    storage.setItem(WALLET_CONNECTED_STORAGE_KEY, ADDR);
    let locked = true;
    const rawReport = {
      active: { address: ADDR, publicKey: PUBKEY, type: "p2wpkh" },
      signing: {
        psbt: {
          supported: true,
          sighashTypes: [1],
          inputScope: "selected",
          externalInputs: "any",
          marketplaceDelivery: ["wallet-owned-detached"],
          marketplaceIntents: ["invalidate_offers"],
        },
        psbtBatch: {
          supported: true,
          sighashTypes: [1],
          inputScope: "selected",
          maxRequests: 8,
          maxListingRequests: 40,
          marketplaceBundles: ["fund-policy-offer"],
        },
      },
    };
    const wallet = fakeProvider((method) => {
      if (method === "xcp_accounts") return locked ? [] : [ADDR];
      if (method === "xcp_getAddresses") {
        if (locked) throw Object.assign(new Error("Unauthorized - not connected to wallet"), { code: 4100 });
        return rawReport;
      }
      return connected()(method);
    });
    const session = new WalletSession({ provider: wallet.provider, lockOnEmptyReconcile: true });
    session.start();
    await flush();
    expect(wallet.calls).toEqual(["xcp_accounts"]);
    expect(session.getState()).toMatchObject({
      readyState: "locked",
      address: ADDR,
      addressMetadataSynced: false,
      addressReport: null,
      signingCapabilities: null,
    });
    await expect(session.refreshAddresses()).resolves.toBeNull();
    expect(wallet.calls).toEqual(["xcp_accounts"]);

    // Unlocking triggers exactly one live xcp_getAddresses and populates capabilities + raw report.
    locked = false;
    wallet.emit("accountsChanged", [ADDR]);
    await flush();
    expect(wallet.calls.filter((c) => c === "xcp_getAddresses")).toHaveLength(1);
    expect(session.getState()).toMatchObject({
      readyState: "connected",
      publicKey: PUBKEY,
      addressMetadataSynced: true,
      addressReport: rawReport,
    });
    expect(session.getState().signingCapabilities?.psbtBatch.maxListingRequests).toBe(40);
    await expect(session.refreshAddresses()).resolves.toEqual(rawReport);
    expect(wallet.calls.filter((c) => c === "xcp_getAddresses")).toHaveLength(1);
    session.stop();
  });

  it("probes xcp_accounts before xcp_getAddresses on unlocked restore, and connects with one xcp_getAddresses", async () => {
    storage.setItem(WALLET_CONNECTED_STORAGE_KEY, ADDR);
    const restoreWallet = fakeProvider(connected());
    const restored = new WalletSession({ provider: restoreWallet.provider });
    restored.start();
    await flush();
    expect(restoreWallet.calls[0]).toBe("xcp_accounts");
    expect(restoreWallet.calls.filter((c) => c === "xcp_getAddresses")).toHaveLength(1);
    expect(restored.getState()).toMatchObject({
      addressMetadataSynced: true,
      publicKey: PUBKEY,
      addressReport: { active: { address: ADDR, publicKey: PUBKEY, type: "p2wpkh" } },
    });
    restored.stop();

    storage.removeItem(WALLET_CONNECTED_STORAGE_KEY);
    const connectWallet = fakeProvider(connected());
    const fresh = new WalletSession({ provider: connectWallet.provider });
    fresh.start();
    await fresh.connect();
    await flush();
    expect(connectWallet.calls.filter((c) => c === "xcp_getAddresses")).toHaveLength(1);
    expect(fresh.getState().addressMetadataSynced).toBe(true);
    fresh.stop();
  });

  it("reconciles at 60s by default, backs off on empty replies up to 5m, and reconciles on tab visibility", async () => {
    vi.useFakeTimers();
    try {
      storage.setItem(WALLET_CONNECTED_STORAGE_KEY, ADDR);
      let onVisible: (() => void) | null = null;
      const wallet = fakeProvider((method) => {
        if (method === "xcp_accounts") return [];
        return connected()(method);
      });
      const session = new WalletSession({
        provider: wallet.provider,
        subscribeVisible: (cb) => {
          onVisible = cb;
          return () => {};
        },
      });
      session.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(wallet.calls).toEqual(["xcp_accounts"]);

      // Initial empty reply sets emptyReconciles=1, but first scheduled timer fired at 60s (scheduled before first empty resolved).
      await vi.advanceTimersByTimeAsync(59_000);
      expect(wallet.calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(wallet.calls).toHaveLength(2);

      // Now emptyReconciles=2 -> next timer is 240s (60s * 2^2). Nothing at 120s.
      await vi.advanceTimersByTimeAsync(120_000);
      expect(wallet.calls).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(wallet.calls).toHaveLength(3);

      // Now emptyReconciles=3 -> capped at 300s (5 min).
      await vi.advanceTimersByTimeAsync(299_000);
      expect(wallet.calls).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(wallet.calls).toHaveLength(4);

      // Becoming visible after >5s reconciles immediately and resets backoff to 60s; rapid repeat is throttled.
      await vi.advanceTimersByTimeAsync(6_000);
      onVisible!();
      await vi.advanceTimersByTimeAsync(0);
      expect(wallet.calls).toHaveLength(5);
      onVisible!();
      await vi.advanceTimersByTimeAsync(0);
      expect(wallet.calls).toHaveLength(5);

      session.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("signing", () => {
  it("treats an unauthorized signing answer as the disconnect it could not see", async () => {
    const { provider } = fakeProvider((method) => {
      if (method === "xcp_signMessage") throw Object.assign(new Error("Unauthorized"), { code: 4100 });
      return connected()(method);
    });
    const session = new WalletSession({ provider });
    session.start();
    await session.connect();
    await expect(session.signMessage("hi")).rejects.toMatchObject({ code: "unauthorized" });
    expect(session.getState().readyState).toBe("disconnected");
    expect(session.getState().connectError).toMatch(/no longer connected/);
    session.stop();
  });

  it("refuses to sign without a wallet", async () => {
    const session = new WalletSession();
    session.start();
    await expect(session.signMessage("hi")).rejects.toMatchObject({ code: "wallet_missing" });
    session.stop();
  });
});
