import { getStorage } from "@/config";
import { fetchAddressBalances } from "@/counterparty/api";
import { canVerifyBip322 } from "@/crypto/bip322";
import { isReloadRequired, isWalletSdkError, RELOAD_REQUIRED_MESSAGE, WalletSdkError } from "@/errors";
import {
  ANY_ADDRESS,
  accountChangeKeepsIdentity,
  type CanSignPolicy,
  CHECKING_ADDRESS_ACCESS,
  connectionProofForIdentity,
  type WalletAddressAccess,
  walletAddressAccess,
} from "@/provider/address-access";
import type { IntentDescriber, ProviderPsbtSigningCapabilities } from "@/provider/capabilities";
import type { CommitAndRevealParams, CommitAndRevealResult } from "@/provider/commit-reveal";
import { friendlyError } from "@/provider/friendly-error";
import { createProofMessage, validateProof, verifyDeclaredConnectionSignature } from "@/provider/proof";
import { randomNonce } from "@/provider/sign-in";
import type {
  ConnectionProof,
  ConnectResult,
  SignPsbtParams,
  SignPsbtRequest,
  SignPsbtsRequest,
  WalletAddresses,
  XcpProvider,
} from "@/provider/types";
import { parseWalletAddresses, type WalletAddressReport, XcpWallet } from "@/provider/wallet";
import type { ComposeSigner } from "@/transaction/compose";
import { forgetRememberedWallet, rememberedWallet, rememberWallet } from "@/wallets/choice";
import type { WalletCandidate, WalletDescriptor, WalletId } from "@/wallets/descriptor";
import type { WalletDiscovery } from "@/wallets/discovery";

/**
 * Wallet session state machine: discover, restore, adopt, reconcile, reverify.
 * Framework-free; hosts subscribe to `getState()`.
 */

/**
 * `detecting` and `not_installed` are distinct: a page shows a stored identity for one and a connect button for the other.
 * `reload_required` is terminal for the page: the wallet was updated or restarted and this page's link to it is
 * gone. The address and the remembered connection are kept (the site was not revoked); nothing reaches the wallet
 * until the page reloads, so show a "Reload page" prompt and disable signing.
 */
export type WalletReadyState =
  | "detecting"
  | "not_installed"
  | "disconnected"
  | "connected"
  | "locked"
  | "reload_required";

/** `unverified` is the resting state (no proof to check); `failed` means a proof was supplied and did not verify. */
export type ProofStatus = "unverified" | "verified" | "failed";

/** What the connect button should do: open an install panel, open a chooser, connect, or reload the page. */
export type ConnectAction = "install" | "choose" | "connect" | "reload";

export interface WalletSessionState {
  readyState: WalletReadyState;
  /** The address this site signs and acts as — the identity. */
  address: string | null;
  /** The wallet's active account. Equals `address` unless a Legacy account
   *  was promoted to sign as its paired SegWit sibling. */
  activeAddress: string | null;
  /** Every account the wallet granted, active first. One for XCP Wallet; all of them for Horizon. */
  accounts: string[];
  connectionProof: ConnectionProof | null;
  proofStatus: ProofStatus;
  /** The identity's public key, when the wallet can supply one. */
  publicKey: string | null;
  connecting: boolean;
  /** A message fit for a person, from the last failed connect. */
  connectError: string | null;
  /** The last failure, with its code, for a host that branches. */
  lastError: WalletSdkError | null;
  /** What the wallet actually granted after the paired-capability request. */
  addressAccess: WalletAddressAccess;
  /** The paired LEGACY address when it is not the identity: it can hold
   *  assets and sign its own inputs, but never signs anything this site
   *  verifies — an asset source, never the signer. */
  legacySource: string | null;
  /** Parsed PSBT signing capabilities from the latest live `xcp_getAddresses`, or null. */
  signingCapabilities: ProviderPsbtSigningCapabilities | null;
  /** Raw payload from the latest live `xcp_getAddresses` response, for host-specific capability fields. */
  addressReport: Record<string, unknown> | null;
  /** True once live `xcp_getAddresses` has run after an active grant was confirmed for the current session state. */
  addressMetadataSynced: boolean;
  /** True when a provider was supplied instead of being detected. */
  customProvider: boolean;
  /** Every supported wallet, installed or not. Empty without discovery. */
  wallets: WalletCandidate[];
  /** The wallet the session is bound to; null until one is chosen or restored. */
  wallet: WalletId | null;
  connectAction: ConnectAction;
  /** True once the page must reload to reach the wallet; mirrors `readyState: "reload_required"`. */
  reloadRequired: boolean;
}

export interface WalletSessionEvents {
  /** Connect was pressed and no wallet was there to answer. */
  onMissing?: () => void;
  onConnected?: (address: string) => void;
  /** The person declined in the wallet's own prompt. */
  onRejected?: () => void;
}

export interface WalletSessionOptions {
  /** A provider to use outright — a regtest runner, a native bridge. */
  provider?: XcpProvider;
  /** The supported wallets and which are installed. The web entry's `discoverWallets()`. Absent, the session reports `not_installed`. */
  wallets?: WalletDiscovery;
  /** The origin proofs are issued for. Required to verify any proof. */
  origin?: string;
  /** Learn that another tab wrote or cleared the stored session. */
  subscribeStorage?: (key: string, onChange: (value: string | null) => void) => () => void;
  /** Whether the page is being looked at; the reconcile loop waits otherwise. */
  isVisible?: () => boolean;
  /** Learn that a hidden page became visible again, so reconciliation runs right away. */
  subscribeVisible?: (onVisible: () => void) => () => void;
  /** Ask for the paired Legacy/SegWit sibling at connect. */
  pairedAddresses?: boolean;
  /** Which addresses this site can verify signatures from. Decides the identity
   *  under a paired grant (see address-access.ts). Default: every address. */
  canSign?: CanSignPolicy;
  /** How a PSBT request's intent is named in a capability error. */
  describeIntent?: IntentDescriber;
  events?: WalletSessionEvents;
  /** Passive reconcile cadence. Default 60s — empty replies back off up to 5m until visibility/events reset it. */
  reconcileMs?: number;
  /** Treat an empty passive answer as a lock. Off by default: a cold worker answers empty too. */
  lockOnEmptyReconcile?: boolean;
  /** The dialect this provider's `signMessage` produces. XCP Wallet: BIP-322 (omit). Horizon: BIP-137. */
  messageVerification?: ConnectionProof["verification"];
  messageVerificationForAddress?: (address: string) => ConnectionProof["verification"];
  /** Ask a wallet that grants without proving (Horizon) to sign the connection proof at connect: one more prompt, and connect is login. */
  proofOnConnect?: boolean;
}

/**
 * Stored address for optimistic restore. A cold MV3 worker answers `xcp_accounts`
 * with [] even for an approved origin, so [] never means revoked.
 */
export const WALLET_CONNECTED_STORAGE_KEY = "xcp-wallet-connected";
/** Public display metadata only. Never substitutes for live signing permission. */
const ADDRESS_METADATA_STORAGE_KEY = "xcp-wallet-addresses";

const DEFAULT_RECONCILE_MS = 60_000;
const MAX_EMPTY_RECONCILE_MS = 300_000;
const VISIBLE_RECONCILE_MIN_GAP_MS = 5_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function storageGet(key: string): string | null {
  try {
    return getStorage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}
function storageSet(key: string, value: string) {
  try {
    getStorage()?.setItem(key, value);
  } catch {}
}
function storageRemove(key: string) {
  try {
    getStorage()?.removeItem(key);
  } catch {}
}

const INITIAL: WalletSessionState = {
  readyState: "detecting",
  address: null,
  activeAddress: null,
  accounts: [],
  connectionProof: null,
  proofStatus: "unverified",
  publicKey: null,
  connecting: false,
  connectError: null,
  lastError: null,
  addressAccess: CHECKING_ADDRESS_ACCESS,
  legacySource: null,
  signingCapabilities: null,
  addressReport: null,
  addressMetadataSynced: false,
  customProvider: false,
  wallets: [],
  wallet: null,
  connectAction: "install",
  reloadRequired: false,
};

export class WalletSession {
  private state: WalletSessionState;
  private readonly listeners = new Set<() => void>();
  private readonly options: WalletSessionOptions;
  private readonly discovery: WalletDiscovery | null;
  private wallet: XcpWallet | null = null;
  private walletListening = false;
  private descriptor: WalletDescriptor | null = null;
  private started = false;
  private stopped = false;
  private connecting = false;
  private disconnecting = false;
  private keyedPublicKey: { address: string; publicKey: string } | null = null;
  /** Prevents a reconcile tick from re-asking for a proof already answered. */
  private verifiedAddress: string | null = null;
  /** Lock/unlock preserves scope; identity, permission and disconnect changes do not. */
  private signingGeneration = 0;
  private unlocking: { wallet: XcpWallet; promise: Promise<ConnectResult> } | null = null;
  /** Sticky for the page's lifetime: only a reload brings the bridge back. */
  private reloadRequired: WalletSdkError | null = null;
  /** True once live `xcp_getAddresses` has been read for the current unlock/account epoch. */
  private metadataSynced = false;
  private metadataRefreshInFlight: { active: string; promise: Promise<void> } | null = null;
  private reconciling: Promise<string[]> | null = null;
  private reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  private emptyReconciles = 0;
  private lastReconcileAt = 0;
  private cleanups: (() => void)[] = [];

  constructor(options: WalletSessionOptions = {}) {
    this.options = options;
    this.discovery = options.wallets ?? null;
    this.state = { ...INITIAL, customProvider: options.provider !== undefined };
  }

  // ---- observable ----

  getState(): WalletSessionState {
    return this.state;
  }

  get address(): string | null {
    return this.state.address;
  }

  get publicKey(): string | null {
    return this.state.publicKey;
  }

  get connectionProof(): ConnectionProof | null {
    return this.state.connectionProof;
  }

  get messageVerification(): ConnectionProof["verification"] {
    return this.messageVerificationFor(this.state.address);
  }

  private messageVerificationFor(address: string | null): ConnectionProof["verification"] {
    return (
      (address ? this.options.messageVerificationForAddress?.(address) : undefined) ??
      this.options.messageVerification ??
      (address ? this.descriptor?.messageVerificationForAddress?.(address) : undefined) ??
      this.descriptor?.messageVerification
    );
  }

  /** The session as the compose pipeline sees it. */
  asSigner(): ComposeSigner {
    return this;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private set(patch: Partial<WalletSessionState>) {
    if (this.reloadRequired) {
      // Nothing (a storage event, a late answer) moves the page out of reload_required.
      patch = { ...patch };
      if (patch.readyState !== undefined) patch.readyState = "reload_required";
      if (patch.connectAction !== undefined) patch.connectAction = "reload";
    }
    if (
      (patch.address !== undefined && patch.address !== this.state.address) ||
      (patch.legacySource !== undefined && patch.legacySource !== this.state.legacySource) ||
      (patch.addressAccess !== undefined &&
        JSON.stringify(patch.addressAccess) !== JSON.stringify(this.state.addressAccess)) ||
      patch.readyState === "disconnected" ||
      patch.readyState === "not_installed" ||
      (patch.readyState === "reload_required" && this.state.readyState !== "reload_required")
    )
      this.signingGeneration += 1;
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  // ---- lifecycle ----

  /** Idempotent. Returns the stop function. */
  start(): () => void {
    if (this.started) return () => this.stop();
    this.started = true;
    this.stopped = false;

    if (this.wallet) {
      this.attachWalletListeners(this.wallet);
      void this.reconcile();
    }

    const key = WALLET_CONNECTED_STORAGE_KEY;
    // The storage event is the only cross-tab connect signal; the provider emits nothing on connect.
    if (this.options.subscribeStorage) {
      this.cleanups.push(
        this.options.subscribeStorage(key, (value) => {
          if (this.stopped) return;
          if (value && value !== "1") {
            this.adopt(value, null, "unverified", { fetchMetadata: false });
            void this.reconcile();
          } else if (value === null) {
            this.clearSession("disconnected");
          }
        }),
      );
    }

    if (this.options.subscribeVisible) {
      this.cleanups.push(
        this.options.subscribeVisible(() => {
          if (this.stopped || this.reloadRequired) return;
          this.emptyReconciles = 0;
          if (Date.now() - this.lastReconcileAt >= VISIBLE_RECONCILE_MIN_GAP_MS) {
            void this.reconcile().finally(() => this.scheduleReconcile());
          } else {
            this.scheduleReconcile();
          }
        }),
      );
    }

    this.scheduleReconcile();

    if (this.options.provider) {
      this.initWallet(this.options.provider);
    } else if (this.discovery) {
      this.cleanups.push(this.discovery.subscribe((candidates) => this.onCandidates(candidates)));
      this.onCandidates(this.discovery.snapshot());
    } else {
      this.set({ readyState: "not_installed", connectAction: "install" });
    }

    return () => this.stop();
  }

  stop(): void {
    this.stopped = true;
    this.started = false;
    this.clearReconcileTimer();
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    this.detachWalletListeners();
  }

  private clearReconcileTimer() {
    if (this.reconcileTimer !== null) {
      clearTimeout(this.reconcileTimer);
      this.reconcileTimer = null;
    }
  }

  private nextReconcileDelay(): number {
    if (this.options.reconcileMs !== undefined) return this.options.reconcileMs;
    return Math.min(DEFAULT_RECONCILE_MS * 2 ** Math.min(this.emptyReconciles, 3), MAX_EMPTY_RECONCILE_MS);
  }

  private scheduleReconcile() {
    this.clearReconcileTimer();
    if (this.stopped || !this.started || this.reloadRequired) return;
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = null;
      void this.reconcile().finally(() => this.scheduleReconcile());
    }, this.nextReconcileDelay());
  }

  private attachWalletListeners(wallet: XcpWallet) {
    if (this.walletListening) return;
    wallet.on("accountsChanged", this.onAccountsChanged);
    wallet.on("disconnect", this.onDisconnect);
    this.walletListening = true;
  }

  private detachWalletListeners() {
    if (!this.walletListening || !this.wallet) return;
    this.wallet.off("accountsChanged", this.onAccountsChanged);
    this.wallet.off("disconnect", this.onDisconnect);
    this.walletListening = false;
  }

  private initWallet(provider: XcpProvider) {
    if (this.wallet) return;
    const wallet = new XcpWallet(provider, {
      pairedAddresses: this.options.pairedAddresses,
      describeIntent: this.options.describeIntent,
      onReloadRequired: (error) => {
        if (this.wallet === wallet) this.markReloadRequired(error);
      },
    });
    this.wallet = wallet;
    this.metadataSynced = false;
    this.metadataRefreshInFlight = null;
    this.attachWalletListeners(wallet);

    const stored = storageGet(WALLET_CONNECTED_STORAGE_KEY);
    if (stored && stored !== "1") {
      this.set({
        readyState: "connected",
        connectAction: "connect",
        activeAddress: stored,
        address: stored,
        signingCapabilities: null,
        addressReport: null,
        addressMetadataSynced: false,
      });
      try {
        const cached = JSON.parse(storageGet(ADDRESS_METADATA_STORAGE_KEY) ?? "null");
        const addresses =
          cached?.wallet === this.state.wallet ? parseWalletAddresses(cached?.addresses) : null;
        if (addresses?.active.address === stored)
          this.applyAddressMetadata(stored, addresses, { live: false });
      } catch {
        /* A malformed cache must not prevent wallet recovery. */
      }
      // Probe xcp_accounts first; xcp_getAddresses runs only after an active unlocked grant is confirmed.
      void this.reconcile();
    } else {
      this.set({ readyState: "disconnected", connectAction: "connect" });
    }
  }

  // ---- wallet choice ----

  /** Binding is choosing: nothing is bound until a stored address names a wallet or connect() picks one. */
  private onCandidates(candidates: WalletCandidate[]) {
    if (this.stopped) return;
    this.set({ wallets: candidates });
    if (this.wallet) return;
    const restore = this.restoreTarget(candidates);
    if (restore) {
      this.bind(restore);
      return;
    }
    const installed = candidates.filter((c) => c.installed);
    this.set({
      readyState: installed.length === 0 ? "not_installed" : "disconnected",
      connectAction: this.resolvable(installed) ? "connect" : installed.length === 0 ? "install" : "choose",
    });
  }

  /** A stored address restores through the wallet remembered with it; one stored before choices were recorded came from XCP Wallet. */
  private restoreTarget(candidates: WalletCandidate[]): WalletDescriptor | null {
    if (!this.discovery || !storageGet(WALLET_CONNECTED_STORAGE_KEY)) return null;
    const id = this.rememberedId() ?? "xcp";
    return candidates.some((c) => c.id === id && c.installed) ? this.discovery.descriptor(id) : null;
  }

  private rememberedId(): WalletId | null {
    return this.discovery ? rememberedWallet(this.discovery.wallets.map((w) => w.id)) : null;
  }

  /** The wallet connect() uses without being told: the only one installed, or the remembered one. */
  private resolvable(installed: WalletCandidate[]): WalletDescriptor | null {
    if (!this.discovery) return null;
    if (installed.length === 1) return this.discovery.descriptor(installed[0]!.id);
    const remembered = this.rememberedId();
    return remembered && installed.some((c) => c.id === remembered)
      ? this.discovery.descriptor(remembered)
      : null;
  }

  private bind(descriptor: WalletDescriptor) {
    this.descriptor = descriptor;
    this.set({ wallet: descriptor.id });
    this.initWallet(descriptor.provider());
  }

  private unbind() {
    this.detachWalletListeners();
    this.wallet = null;
    this.descriptor = null;
    this.keyedPublicKey = null;
    this.verifiedAddress = null;
    this.metadataSynced = false;
    this.metadataRefreshInFlight = null;
    this.emptyReconciles = 0;
    this.set({
      wallet: null,
      signingCapabilities: null,
      addressReport: null,
      addressMetadataSynced: false,
    });
  }

  /** Which wallet a connect goes through, or null with the reason already published. */
  private chooseForConnect(walletId?: WalletId): WalletDescriptor | null {
    const discovery = this.discovery;
    if (!discovery) return null;
    let candidates = this.state.wallets;
    if (!candidates.some((c) => c.installed)) candidates = discovery.refresh();
    const installed = candidates.filter((c) => c.installed);
    if (walletId !== undefined) {
      const wanted = discovery.descriptor(walletId);
      if (wanted && installed.some((c) => c.id === walletId)) return wanted;
      this.fail(new WalletSdkError("wallet_missing", `${wanted?.name ?? walletId} is not installed`));
      this.options.events?.onMissing?.();
      return null;
    }
    const resolved = this.descriptor ?? this.resolvable(installed);
    if (resolved) return resolved;
    if (installed.length === 0) {
      this.fail(new WalletSdkError("wallet_missing", "No supported wallet detected"));
      this.options.events?.onMissing?.();
    } else {
      this.fail(new WalletSdkError("wallet_choice", "More than one wallet is installed"));
    }
    return null;
  }

  private bindForConnect(descriptor: WalletDescriptor) {
    if (this.descriptor !== descriptor) {
      if (this.wallet) this.unbind();
      // A stored address belongs to the wallet remembered with it; a different choice starts clean.
      if (storageGet(WALLET_CONNECTED_STORAGE_KEY)) this.clearSession("disconnected");
      this.bind(descriptor);
    }
    rememberWallet(descriptor.id);
  }

  private fail(error: WalletSdkError) {
    this.set({ connectError: friendlyError(error), lastError: error });
  }

  /** Drop the remembered choice and the binding, so the next connect asks again. */
  async forgetWallet(): Promise<void> {
    if (this.wallet) await this.disconnect();
    forgetRememberedWallet();
    if (!this.discovery) return;
    this.unbind();
    this.onCandidates(this.discovery.snapshot());
  }

  private readonly onAccountsChanged = (accounts: string[]) => {
    if (this.stopped) return;
    // The extension emits [] on lock and the address again on unlock; revocation arrives as `disconnect`.
    // Identity and grant stay; only the ready state changes. A request while locked opens the unlock screen.
    if (accounts.length === 0) {
      this.markLocked();
      return;
    }
    this.emptyReconciles = 0;
    this.set({ accounts });
    this.followAccount(accounts[0]!);
    if (!this.metadataSynced) void this.refreshAddressMetadata(accounts[0]!);
    this.scheduleReconcile();
  };

  private markLocked() {
    this.metadataSynced = false;
    if (this.state.readyState === "connected") {
      this.set({ readyState: "locked", addressMetadataSynced: false });
    } else if (this.state.addressMetadataSynced) {
      this.set({ addressMetadataSynced: false });
    }
  }

  /** A switch inside the granted pair keeps identity and proof; any other account is a new identity, re-proved quietly. */
  private followAccount(addr: string) {
    const withinPair = this.state.activeAddress !== addr && this.keepsIdentity(addr);
    this.adopt(addr, null);
    if (!withinPair) void this.reverify(addr);
  }

  /**
   * A move inside the granted pair keeps the identity only while the new active
   * account cannot be the identity itself: under a SegWit-only policy the Legacy
   * sibling stays a source, but a site that signs as any address follows the switch.
   */
  private keepsIdentity(addr: string): boolean {
    const access = this.state.addressAccess;
    if (!accountChangeKeepsIdentity(access, addr)) return false;
    return addr === access.identity || !(this.options.canSign ?? ANY_ADDRESS)(addr);
  }

  /**
   * A wallet that grants several addresses at once has no active account to
   * follow, so the first grant settles on the one holding Counterparty balances.
   * Only on a fresh grant, only when the default holds nothing; a read that
   * fails settles nothing.
   */
  private async settleAccount(accounts: string[]) {
    const wallet = this.wallet;
    if (!wallet || accounts.length < 2) return;
    const [active] = accounts;
    const holdings = async (address: string) => {
      try {
        return (await fetchAddressBalances(address)).filter((row) => !row.utxo && BigInt(row.quantity) > 0n)
          .length;
      } catch {
        return 0;
      }
    };
    if ((await holdings(active!)) > 0) return;
    const counts = await Promise.all(accounts.slice(1, 6).map(async (a) => [a, await holdings(a)] as const));
    const [best, count] = counts.reduce((top, next) => (next[1] > top[1] ? next : top), [
      active!,
      0,
    ] as readonly [string, number]);
    if (count === 0 || best === active || this.stopped || this.state.activeAddress !== active) return;
    await this.switchAccount(best).catch(() => {});
  }

  /** `{}` is a revocation and ends the session; a reload-required 4900 keeps it and asks for a reload. */
  private readonly onDisconnect = (payload?: unknown) => {
    if (this.stopped) return;
    if (isReloadRequired(payload)) {
      this.markReloadRequired(
        new WalletSdkError(
          "reload_required",
          payload instanceof Error ? payload.message : RELOAD_REQUIRED_MESSAGE,
          {
            cause: payload,
            walletCode: 4900,
          },
        ),
      );
      return;
    }
    this.clearSession("disconnected");
  };

  /** Storage and identity are left alone: the connection was not revoked, and the reloaded page restores it. */
  private markReloadRequired(error: WalletSdkError) {
    if (this.reloadRequired) return;
    this.reloadRequired = error;
    this.clearReconcileTimer();
    this.set({
      readyState: "reload_required",
      connectAction: "reload",
      reloadRequired: true,
      connecting: false,
      connectError: friendlyError(error),
      lastError: error,
    });
  }

  // ---- state transitions ----

  private clearSession(readyState: WalletReadyState, connectError: string | null = null) {
    this.keyedPublicKey = null;
    this.verifiedAddress = null;
    this.metadataSynced = false;
    this.metadataRefreshInFlight = null;
    this.emptyReconciles = 0;
    storageRemove(WALLET_CONNECTED_STORAGE_KEY);
    storageRemove(ADDRESS_METADATA_STORAGE_KEY);
    this.set({
      readyState,
      address: null,
      activeAddress: null,
      accounts: [],
      connectionProof: null,
      proofStatus: "unverified",
      publicKey: null,
      addressAccess: CHECKING_ADDRESS_ACCESS,
      legacySource: null,
      signingCapabilities: null,
      addressReport: null,
      addressMetadataSynced: false,
      connectError,
    });
  }

  /** Only an actual account change resets identity; passive `xcp_accounts` replies repeat the active account. */
  private adopt(
    addr: string,
    proof: ConnectionProof | null,
    status: ProofStatus = "unverified",
    options: { fetchMetadata?: boolean } = {},
  ) {
    const activeChanged = this.state.activeAddress !== addr;
    // Inside the granted pair the identity, its proof and the session stay; the metadata refresh re-derives the source.
    const withinPair = activeChanged && this.keepsIdentity(addr);
    const patch: Partial<WalletSessionState> = { readyState: "connected", connectError: null };
    if (proof) {
      patch.connectionProof = proof;
      patch.proofStatus = status;
    } else if (activeChanged && !withinPair) {
      patch.connectionProof = null;
      patch.proofStatus = "unverified";
    }
    if (activeChanged) {
      patch.activeAddress = addr;
      this.metadataSynced = false;
      patch.addressMetadataSynced = false;
    }
    if (activeChanged && !withinPair) {
      patch.address = addr;
      this.keyedPublicKey = null;
      patch.publicKey = null;
      patch.addressAccess = CHECKING_ADDRESS_ACCESS;
      patch.legacySource = null;
      patch.signingCapabilities = null;
      patch.addressReport = null;
    }
    storageSet(WALLET_CONNECTED_STORAGE_KEY, addr);
    this.set(patch);
    if (activeChanged && options.fetchMetadata !== false) void this.refreshAddressMetadata(addr);
  }

  /** Apply display metadata from either localStorage cache (`live: false`) or a live `xcp_getAddresses` reply (`live: true`). */
  private applyAddressMetadata(
    active: string,
    addresses: WalletAddresses | null,
    options: { live: boolean; raw?: Record<string, unknown> | null },
  ) {
    if (this.stopped || this.state.activeAddress !== active) return;
    if (options.live) this.metadataSynced = true;
    // Locked/cold providers cannot report metadata. Keep the last known display,
    // but readyToSign will still demand fresh metadata before using a paired grant.
    if (!addresses && this.state.addressAccess.kind !== "checking") {
      if (options.live) {
        this.set({
          signingCapabilities: null,
          addressReport: options.raw ?? null,
          addressMetadataSynced: true,
        });
      }
      return;
    }
    const access = walletAddressAccess(active, addresses, this.options.canSign ?? ANY_ADDRESS);
    const identity = access.identity ?? active;
    const match = [addresses?.active, addresses?.legacy, addresses?.segwit].find(
      (c) => c?.address === identity,
    );
    this.keyedPublicKey = match ? { address: identity, publicKey: match.publicKey } : null;
    this.set({
      address: identity,
      publicKey: this.keyedPublicKey?.publicKey ?? null,
      addressAccess: access,
      legacySource: access.legacySource,
      ...(options.live
        ? {
            signingCapabilities: addresses?.signing ?? null,
            addressReport: options.raw ?? null,
            addressMetadataSynced: true,
          }
        : {}),
    });
    if (options.live && addresses && addresses.active.address === active) {
      const { active: account, legacy, segwit } = addresses;
      const cached = JSON.stringify({
        wallet: this.state.wallet,
        addresses: { active: account, legacy, segwit },
      });
      if (storageGet(ADDRESS_METADATA_STORAGE_KEY) !== cached)
        storageSet(ADDRESS_METADATA_STORAGE_KEY, cached);
    }
  }

  /** Identity, key and signing capabilities come from one `xcp_getAddresses` answer, deduplicated per active account. */
  private refreshAddressMetadata(active: string, known?: WalletAddressReport): Promise<void> {
    if (known !== undefined) {
      this.applyAddressMetadata(active, known.addresses, { live: true, raw: known.raw });
      return Promise.resolve();
    }
    if (this.metadataRefreshInFlight?.active === active) {
      return this.metadataRefreshInFlight.promise;
    }
    const wallet = this.wallet;
    if (!wallet) return Promise.resolve();
    const promise = (async () => {
      const report = await wallet.getAddressReport();
      if (this.stopped || this.wallet !== wallet || this.state.activeAddress !== active) return;
      this.applyAddressMetadata(active, report.addresses, { live: true, raw: report.raw });
    })();
    const entry = { active, promise };
    this.metadataRefreshInFlight = entry;
    return promise.finally(() => {
      if (this.metadataRefreshInFlight === entry) this.metadataRefreshInFlight = null;
    });
  }

  /** Declining the proof prompt is not declining to connect: the session stays, unverified. */
  private async signConnectionProof(
    wallet: XcpWallet,
    active: string,
    identity: string,
  ): Promise<ConnectionProof | null> {
    const origin = this.options.origin;
    if (!origin) return null;
    const message = createProofMessage({
      origin,
      nonce: randomNonce(),
      issued: Math.floor(Date.now() / 1000),
    });
    try {
      const signature = await wallet.signMessage(message, identity !== active ? identity : undefined);
      const verification = this.messageVerificationFor(identity);
      return { address: identity, message, signature, ...(verification ? { verification } : {}) };
    } catch {
      return null;
    }
  }

  /** An unverifiable address type reports `unverified`, never `failed`. */
  private async checkProof(proof: ConnectionProof, addr: string): Promise<ProofStatus> {
    if (!this.options.origin) return "unverified";
    if (proof.verification?.method !== "BIP-137" && !canVerifyBip322(addr)) return "unverified";
    const check = await validateProof(proof, this.options.origin, addr, {
      verifySignature: async (message, signature, address) => {
        try {
          return verifyDeclaredConnectionSignature(proof, message, signature, address);
        } catch {
          return false;
        }
      },
    });
    if (!check.valid) console.warn("[wallet] connection proof did not verify:", check.reason);
    return check.valid ? "verified" : "failed";
  }

  /**
   * `xcp_accounts` first: a non-empty answer proves the grant and makes the following
   * `xcp_requestAccounts` silent. An empty answer stays unverified rather than risk a prompt.
   */
  private async reverify(addr: string) {
    const wallet = this.wallet;
    if (!wallet || this.verifiedAddress === addr) return;
    this.verifiedAddress = addr;
    try {
      const accounts = await wallet.getAccounts();
      if (!accounts.includes(addr)) {
        this.verifiedAddress = null;
        return;
      }
      const result = await wallet.connect({ quiet: true });
      if (this.stopped || this.state.activeAddress !== addr || result.accounts[0] !== addr) return;
      const identity = this.state.address ?? addr;
      const proof = connectionProofForIdentity(result, identity);
      if (!proof) return;
      const status = await this.checkProof(proof, identity);
      if (this.state.activeAddress !== addr) return;
      this.set({ connectionProof: proof, proofStatus: status });
    } catch {
      this.verifiedAddress = null;
    }
  }

  /** An empty answer never demotes the optimistic state. */
  private async reconcile(): Promise<string[]> {
    if (this.reconciling) return this.reconciling;
    const run = this.runReconcile();
    this.reconciling = run;
    try {
      return await run;
    } finally {
      if (this.reconciling === run) this.reconciling = null;
    }
  }

  private async runReconcile(): Promise<string[]> {
    const wallet = this.wallet;
    if (!wallet || this.stopped || this.disconnecting || this.reloadRequired) return [];
    if (!storageGet(WALLET_CONNECTED_STORAGE_KEY)) return [];
    if (this.options.isVisible && !this.options.isVisible()) return [];
    this.lastReconcileAt = Date.now();
    try {
      const accounts = await wallet.getAccounts();
      if (this.stopped || this.disconnecting) return [];
      if (accounts.length > 0) {
        this.emptyReconciles = 0;
        this.set({ accounts });
        this.followAccount(accounts[0]!);
        if (!this.metadataSynced) void this.refreshAddressMetadata(accounts[0]!);
      } else {
        this.emptyReconciles += 1;
        if (this.options.lockOnEmptyReconcile) this.markLocked();
      }
      return accounts;
    } catch {
      return [];
    }
  }

  /**
   * Read the live `xcp_getAddresses` report, gated on an active unlocked grant (`xcp_accounts`).
   * Returns the cached live report when already synced for the current active account; returns
   * null without calling `xcp_getAddresses` when disconnected, locked, or reload-required.
   */
  async refreshAddresses(options: { force?: boolean } = {}): Promise<Record<string, unknown> | null> {
    const wallet = this.wallet;
    if (
      !wallet ||
      this.stopped ||
      this.disconnecting ||
      this.reloadRequired ||
      !this.state.address ||
      this.state.readyState === "disconnected" ||
      this.state.readyState === "not_installed" ||
      this.state.readyState === "locked"
    ) {
      return null;
    }
    if (!options.force && this.metadataSynced) return this.state.addressReport;
    const accounts = await this.reconcile();
    if (accounts.length === 0 || this.stopped || this.disconnecting || this.reloadRequired) return null;
    const active = accounts[0]!;
    if (!options.force && this.metadataSynced && this.state.activeAddress === active) {
      return this.state.addressReport;
    }
    await this.refreshAddressMetadata(active);
    return this.state.activeAddress === active ? this.state.addressReport : null;
  }

  // ---- actions ----

  /** With discovery, `walletId` picks the wallet; omitted, the only installed or remembered one is used. */
  async connect(walletId?: WalletId): Promise<void> {
    if (this.connecting) return;
    if (this.reloadRequired) {
      // The bridge is dead; asking would only wait out the acknowledgement timeout.
      this.fail(this.reloadRequired);
      return;
    }
    if (this.discovery && (walletId !== undefined || !this.wallet)) {
      const descriptor = this.chooseForConnect(walletId);
      if (!descriptor) return;
      this.bindForConnect(descriptor);
    }
    const wallet = this.wallet;
    if (!wallet) {
      this.fail(new WalletSdkError("wallet_missing", "No wallet extension detected"));
      this.options.events?.onMissing?.();
      return;
    }
    this.connecting = true;
    this.disconnecting = false;
    this.set({ connecting: true, connectError: null, lastError: null });
    try {
      // One passive backstop for an approval that landed after both attempts died.
      let result: ConnectResult;
      try {
        result = await wallet.connect();
      } catch (e) {
        // A genuine denial surfaces; so does a dead bridge, which no backstop can reach.
        if (isWalletSdkError(e, "user_rejected") || isWalletSdkError(e, "reload_required")) throw e;
        await sleep(1500);
        const accounts = await wallet.getAccounts().catch(() => []);
        if (accounts.length === 0) throw e;
        result = { accounts, proof: null };
      }

      if (this.disconnecting) return;
      if (result.accounts.length === 0) {
        const error = new WalletSdkError(
          "invalid_response",
          "The wallet returned no account — open the extension and try again",
        );
        this.set({ connectError: error.message, lastError: error });
        return;
      }
      const addr = result.accounts[0]!;
      const freshGrant = this.state.accounts.length === 0 && !storageGet(WALLET_CONNECTED_STORAGE_KEY);
      this.emptyReconciles = 0;
      this.set({ accounts: result.accounts });
      const report = await wallet.getAddressReport();
      const addresses = report.addresses;
      const access = walletAddressAccess(addr, addresses, this.options.canSign ?? ANY_ADDRESS);
      const identity = access.identity ?? addr;
      // Verification informs the badge; it does not gate connecting.
      const identityProof =
        connectionProofForIdentity(result, identity) ??
        (this.options.proofOnConnect ? await this.signConnectionProof(wallet, addr, identity) : null);
      const status = identityProof ? await this.checkProof(identityProof, identity) : "unverified";
      this.verifiedAddress = addr;
      this.adopt(addr, identityProof, status, { fetchMetadata: false });
      await this.refreshAddressMetadata(addr, report);
      this.scheduleReconcile();
      this.options.events?.onConnected?.(identity);
      if (freshGrant) void this.settleAccount(result.accounts);
    } catch (e) {
      const error =
        e instanceof WalletSdkError ? e : new WalletSdkError("network", friendlyError(e), { cause: e });
      if (error.code === "reload_required") {
        this.markReloadRequired(error);
      } else if (!this.disconnecting) {
        this.clearSession("disconnected", friendlyError(e));
        this.set({ lastError: error });
      }
      if (isWalletSdkError(e, "user_rejected")) this.options.events?.onRejected?.();
    } finally {
      this.connecting = false;
      this.set({ connecting: false });
    }
  }

  /** Act as another granted account. Only wallets that grant several answer; XCP Wallet switches in its own UI. */
  async switchAccount(address: string): Promise<void> {
    const wallet = this.wallet;
    if (!wallet) throw new WalletSdkError("wallet_missing", "Wallet not available");
    if (!this.state.accounts.includes(address))
      throw new WalletSdkError("invalid_argument", "The wallet did not grant that address");
    await wallet.switchAccount(address);
    this.set({ accounts: [address, ...this.state.accounts.filter((a) => a !== address)] });
    this.followAccount(address);
  }

  async disconnect(): Promise<void> {
    this.disconnecting = true;
    // A dead bridge cannot carry the revocation; clearing locally is all this page can do.
    if (this.wallet && !this.reloadRequired) {
      try {
        await this.wallet.disconnect();
      } catch (e) {
        console.warn("[wallet] disconnect failed:", e);
      }
    }
    this.clearSession("disconnected");
  }

  /** Only an explicit signing action may open unlock. Never used by passive reconciliation.
   * Released XCP Wallet builds already support unlock through the connection route.
   * Do not request new paired permissions or replay a signature after a failure. */
  private async readyToSign(wallet: XcpWallet, assertCurrent: () => void): Promise<void> {
    let accounts = await wallet.getAccounts();
    assertCurrent();
    let result: ConnectResult | undefined;
    if (accounts.length === 0) {
      this.markLocked();
      let pending = this.unlocking;
      if (!pending || pending.wallet !== wallet) {
        pending = { wallet, promise: wallet.connect({ quiet: true }) };
        this.unlocking = pending;
      }
      try {
        result = await pending.promise;
      } finally {
        if (this.unlocking === pending) this.unlocking = null;
      }
      assertCurrent();
      accounts = result.accounts;
    }
    const active = accounts[0];
    if (!active || (active !== this.state.activeAddress && !this.keepsIdentity(active))) {
      throw new WalletSdkError(
        "capability",
        "Wallet account changed. Review the action with the selected account.",
      );
    }
    const report = await wallet.getAddressReport();
    const addresses = report.addresses;
    assertCurrent();
    const access = walletAddressAccess(active, addresses, this.options.canSign ?? ANY_ADDRESS);
    if (
      access.kind === "checking" ||
      access.identity !== this.state.address ||
      access.kind !== this.state.addressAccess.kind ||
      access.legacySource !== this.state.legacySource ||
      access.pairedSegwitAddress !== this.state.addressAccess.pairedSegwitAddress
    ) {
      if (addresses) await this.refreshAddressMetadata(active, report);
      throw new WalletSdkError(
        "capability",
        "Wallet address access changed. Review the action before signing.",
      );
    }
    // Catch a lock or missed account event while metadata was read. Only readiness
    // checks are retriable here; never replay a signing request.
    const currentAccounts = await wallet.getAccounts();
    assertCurrent();
    if (currentAccounts[0] !== active) {
      throw new WalletSdkError(
        "capability",
        "Wallet locked or changed accounts. Retry the action when ready.",
      );
    }
    const proof = result ? connectionProofForIdentity(result, access.identity) : null;
    const proofStatus = proof ? await this.checkProof(proof, access.identity) : "unverified";
    assertCurrent();
    this.emptyReconciles = 0;
    this.set({ accounts });
    this.adopt(active, proof, proofStatus, { fetchMetadata: false });
    await this.refreshAddressMetadata(active, report);
    this.scheduleReconcile();
    assertCurrent();
  }

  /** A 4100 from a signing call is the revocation passive polling cannot see. */
  private async withAuthCheck<T>(run: (wallet: XcpWallet) => Promise<T>): Promise<T> {
    const wallet = this.wallet;
    if (!wallet) throw new WalletSdkError("wallet_missing", "Wallet not available");
    if (this.reloadRequired) throw this.reloadRequired;
    if (!this.state.address || !["connected", "locked"].includes(this.state.readyState)) {
      throw new WalletSdkError("unauthorized", "Connect a wallet before signing.");
    }
    const generation = this.signingGeneration;
    const assertCurrent = () => {
      if (
        this.stopped ||
        this.disconnecting ||
        this.wallet !== wallet ||
        generation !== this.signingGeneration
      ) {
        throw new WalletSdkError(
          "capability",
          "Wallet connection changed. Review the action before signing.",
        );
      }
    };
    await this.readyToSign(wallet, assertCurrent);
    try {
      const result = await run(wallet);
      assertCurrent();
      return result;
    } catch (e) {
      if (isWalletSdkError(e, "unauthorized") && this.state.readyState !== "locked") {
        this.clearSession(
          "disconnected",
          "Wallet is no longer connected to this site — reconnect to continue",
        );
        this.set({ lastError: e });
      }
      throw e;
    }
  }

  signMessage(message: string): Promise<string> {
    return this.withAuthCheck((wallet) => {
      const { address: identity, activeAddress: active } = this.state;
      const signer = identity && active && identity !== active ? identity : undefined;
      return wallet.signMessage(message, signer);
    });
  }

  signTransaction(hex: string): Promise<string> {
    return this.withAuthCheck((wallet) => wallet.signTransaction(hex));
  }

  signPsbt(request: SignPsbtRequest<unknown>): Promise<string>;
  signPsbt(
    hex: string,
    signInputs?: Record<string, number[]>,
    sighashTypes?: number[],
    inscription?: SignPsbtParams["inscription"],
  ): Promise<string>;
  signPsbt(
    requestOrHex: SignPsbtRequest<unknown> | string,
    signInputs?: Record<string, number[]>,
    sighashTypes?: number[],
    inscription?: SignPsbtParams["inscription"],
  ): Promise<string> {
    // Editing a draft during unlock must not mutate the queued authorization.
    const request = structuredClone(requestOrHex);
    const inputs = signInputs ? structuredClone(signInputs) : undefined;
    const sighashes = sighashTypes ? [...sighashTypes] : undefined;
    const context = inscription ? structuredClone(inscription) : undefined;
    return this.withAuthCheck((wallet) =>
      typeof request === "string"
        ? wallet.signPsbt(request, inputs, sighashes, context)
        : wallet.signPsbt(request),
    );
  }

  signPsbts(request: SignPsbtsRequest<unknown>): Promise<string[]> {
    const snapshot = structuredClone(request);
    return this.withAuthCheck((wallet) => wallet.signPsbts(snapshot));
  }

  /** `XcpWallet.signCommitAndReveal` under the session's readiness and account checks. */
  signCommitAndReveal<Intent = unknown>(
    params: CommitAndRevealParams<Intent>,
  ): Promise<CommitAndRevealResult> {
    const snapshot = structuredClone(params);
    return this.withAuthCheck((wallet) => wallet.signCommitAndReveal(snapshot));
  }

  broadcastTransaction(hex: string): Promise<string> {
    const wallet = this.wallet;
    if (!wallet) throw new WalletSdkError("wallet_missing", "Wallet not available");
    return wallet.broadcastTransaction(hex);
  }

  getWallet(): XcpWallet | null {
    return this.wallet;
  }
}
