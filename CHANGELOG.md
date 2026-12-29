# Changelog

## 0.8.0 (2026-12-29)

- `signComposedTransaction(signer, source, { hex, psbt })` signs one Core compose result without
  broadcasting it, with the raw-then-PSBT fallback `composeAndBroadcast` already had. For sites
  that must check something between signing and broadcasting.

## 0.7.0 (2026-12-14)

Session reconciliation and `xcp_getAddresses` gating:

- **Probe before authorized read:** `WalletSession` no longer calls `xcp_getAddresses`
  speculatively during optimistic restore from `localStorage` or cross-tab storage
  adoption. Cached display metadata still hydrates synchronously (preserving locked
  reload UX), while live `xcp_getAddresses` runs only after `xcp_accounts` confirms
  an active unlocked grant, on `accountsChanged`, or inside `connect()` / `readyToSign()`.
  Also removes a duplicate `xcp_getAddresses` call during `connect()`.
- **Single source of truth for wallet capabilities:** `WalletSessionState` now exposes
  `signingCapabilities`, `addressReport` (the raw payload returned by the latest live
  `xcp_getAddresses` response, including host-specific fields), and
  `addressMetadataSynced`. `WalletSession.refreshAddresses()` (also exposed on
  `useWallet()`) provides a gated read that reuses the synced live report or probes
  `xcp_accounts` first, returning `null` without calling `xcp_getAddresses` when
  disconnected, locked, or `reload_required`. `XcpWallet.getAddressReport()` returns
  both parsed metadata and the raw wallet object.
- **Event-driven reconciliation with backoff:** `webSessionOptions()` now wires
  `subscribePageVisible` (`visibilitychange` → `"visible"`, throttled with a 5s gap)
  so returning to a tab reconciles immediately. The default backstop cadence moves
  from 15s to 60s and backs off up to 5 minutes on consecutive empty `xcp_accounts`
  replies until visibility, account events, or `connect()` reset it. Explicit
  `reconcileMs` values remain fixed.

## 0.6.0 (2026-12-08)

Opt-in Casa Tookan adapter (`@xcp/wallet-sdk/casatookan` and `CASATOOKAN_WALLET`
from `@xcp/wallet-sdk/web`, excluded from `KNOWN_WALLETS`): mainnet Legacy,
Native SegWit and BIP-86 Taproot key-path signing, selected inputs, preserved
foreign signatures and proprietary PSBT fields, ECDSA/Taproot sighashes, single-
approval batches up to 20 PSBTs, explicit `ECDSA-BIP86` Taproot message proofs,
validated optional `fees` declarations (`PsbtDeclaredFee` on `SignPsbtParams`),
and dual `autoFinalize`/`autoFinalized` partial-signing options. Capabilities
explicitly report `intentValidation: "none"` and `taprootTreeKeyPath: false`.

SDK-wide signing and lifecycle improvements:

- `composeAndBroadcast` / `composeFromUtxoAndBroadcast` PSBT fallback now signs
  unset Taproot inputs with `SIGHASH_DEFAULT` (`0x00`) instead of `SIGHASH_ALL`,
  and respects any explicit input `sighashType`.
- `WalletSession.start()` reattaches wallet listeners idempotently across
  stop/start cycles (React StrictMode) and `connect()`-before-`start()` flows.
- Listing-specific PSBT batch limits (`signing.psbtBatch.maxListingRequests` and
  `listingPsbtBatchLimit`).

Horizon message signing now always sends the selected granted address, including
connection proofs and ordinary active-account signatures. JSON-RPC errors are
handled whether rejected or resolved, preserving their message and wallet code;
malformed responses no longer surface as property-access exceptions. The adapter
also corrects the opposite recovery parity observed on 2.3.1 signatures, only
when the corrected signature verifies for the exact message and address.
Taproot authentication now uses an explicitly declared ECDSA-BIP86 proof: recover
the internal key and require its exact no-tree BIP-86 address. Servers opt in to
the new verifier; it is not a fallback for BIP-137 or BIP-322.

Horizon now reports its tested generic PSBT capabilities separately from wallet
intent validation. Collection/trait funding, acceptance and cancellation are
covered by eight extension-signed regression vectors. Native SegWit commit and
reveal works with two approvals; Taproot output-key reveals fail before prompting
with an explanation of Horizon's untweaked script-path key limitation. See
`docs/horizon.md` for action-level evidence, host integration and remaining limits.

## 0.5.0 (2026-09-30)

For XCP Wallet 0.14 and Counterparty Core 11.5. Version 0.5.0 follows the
v0.4.1 tag; `package.json` had stayed at 0.1.0 through the earlier tags.

Sign-in messages start `xcp-sign-in` instead of `xcp-wallet`. XCP Wallet reserves
messages starting `xcp-wallet\n` for its own connection proofs and refuses to sign
them through `xcp_signMessage`, so `signIn` failed against it. `verifySignIn`
accepts the new sign-in and a connection proof; `validateProof` still accepts only
a connection proof, so a sign-in is never taken for one. `SIGN_IN_PREFIX` and
`PROOF_PREFIX` are exported; `parseProofMessage` and `validateProof` take the
accepted prefixes.

Commit-and-reveal bundles (XCP Wallet 0.14.1+): `signCommitAndReveal` on `XcpWallet`,
`WalletSession` and `useWallet()` signs a Taproot commit and its reveal in one
`xcp_signPsbts` approval, only for a wallet listing `commit-and-reveal` in
`marketplaceBundles` (otherwise `capability` / `unsupported`, before any prompt).
Request 0 is the commit on every input (ALL, or DEFAULT from P2TR), request 1 the
reveal on input 0 with the exact `sign_reveal` claim; the two signed PSBTs are bound
to what was asked. `commitAndRevealRequest` builds the request,
`finalizeCommitAndReveal` turns the signed pair into raw transactions (the reveal's
script-path witness included), and `signPsbts` checks such a bundle by the reveal's
own rule. See `docs/commit-and-reveal.md`.

PSBT bundle capabilities: `xcp_getAddresses`' `signing.psbtBatch` is read with its
`maxPolicyOfferAlternatives` and `marketplaceBundles` (typed `MarketplaceBundleKind`,
unknown kinds kept) and `features()` reports `marketplaceBundles`;
`supportsMarketplaceBundle(capabilities, kind)` tests one. `signPsbts` no longer caps
every bundle at 8: a wallet's reported `maxRequests` applies (and its
`maxPolicyOfferAlternatives` to a `fund_policy_offer` set when it lists
`fund-policy-offer`), refused as `capability` / `batch_limit` past it;
`SIGN_PSBTS_BUNDLE_LIMIT` (8) is the default only for a wallet that reports nothing, and
moved to the capabilities module. `psbtBundleLimit` is exported.

Classic P2PKH message signatures: for a P2PKH (`1…`) address, `verifyBip322`
accepts both the two-item BIP-322 legacy stack and a 65-byte classic BIP-137
signature (headers 27–34; 35–42 refused), chosen by decoded length, with the
recovered key required to hash to the address. XCP Wallet 0.14 moves legacy
signatures and connection proofs to the classic form and labels those proofs
`{ method: "BIP-137", format: "legacy_recoverable" }`; older wallets keep
sending the stack. `verifyDeclaredConnectionSignature` (and so the session and
`verifySignIn`) accepts either form on a P2PKH address whatever the label
says. `pubkeyFromBip322` takes an optional `message` and recovers the key from
a classic signature in the header's encoding, so compose still finds a
`multisig_pubkey`. SegWit and Taproot verification is unchanged.

Taproot compose safety: Core 11.5 answers `encoding=taproot` and `inscription=true`
with an unsigned reveal the compose pipeline cannot sign, and broadcasting the commit
alone would strand its BTC. Compose now refuses those parameters before any request,
and refuses any compose response carrying reveal fields (`reveal_rawtransaction`,
`signed_reveal_rawtransaction`, `envelope_script`, `reveal_*`) before signing, with
the new error code `reveal_unsupported`.

Reload required: an XCP Wallet `4900` with `data.reloadRequired` (the extension
was updated or reloaded, and this page's bridge is dead) maps to the new error
code `reload_required` and is never retried; a plain `4900` keeps its single
retry. The same payload on the provider's `disconnect` event no longer clears
the session: the address and remembered connection stay, and the session moves
to the new sticky `readyState: "reload_required"` with `reloadRequired: true`
and `connectAction: "reload"`. Signing and connect fail fast in that state.
`isReloadRequired()` and `RELOAD_REQUIRED_MESSAGE` are exported;
`XcpWalletOptions.onReloadRequired` reports it from any request;
`useWalletChooser().connect` reloads the page. `WalletReadyState` and
`ConnectAction` gain a member, so exhaustive switches over them need a case.

Keep connected workspaces available while the wallet is locked. Session signing
methods unlock on demand through the existing provider connection route, then
recheck identity and paired access. Cancelled unlocks retain the connection;
changed accounts stop pending actions. PSBT requests are snapshotted before
waiting. Passive reconciliation never asks to unlock.

Add the standalone `/amounts` entry and versioned `/amounts/vectors` JSON.
Draft validation preserves invalid/incomplete text without yielding an amount;
explicit decimal precision and exact raw conversion avoid changing user intent.
Legacy truncating numeric helpers remain available for intentional arithmetic.

Compose and pool-quote parameters now validate against Core field types before
network requests. Raw quantities reject malformed strings and unsafe numbers;
booleans, text and legitimate fractional fee/commission/broadcast fields retain
their own semantics. Unreadable balance values fail instead of becoming zero.
Compose verifies that Core's raw transaction and PSBT agree, binds a provider's
signed result to the same Bitcoin inputs/outputs, and derives PSBT prevout
amounts from parent bytes whose transaction IDs are verified.

## 0.1.0 to 0.4.1

Initial package, seeded from launchpad and made a superset of the exchange and
marketplace copies. Core session (`WalletSession`), typed provider wrapper,
compose pipeline, spent-UTXO journal and address lock, relay client with a
throttle budget, typed Counterparty reads with pagination, pending registry,
pool quote in bigint, BIP-322 and BIP-137 proof verification, sign-in helpers,
React bindings (`WalletProvider`, `useWallet`, `useCompose`, `usePending`,
`useSpendableBalance`, `leaderPolling`). Horizon Wallet adapter (`/horizon` entry) with the
compose pipeline's PSBT path and node broadcast.

Wallet discovery: `discoverWallets()` lists XCP Wallet and Horizon Wallet
with installed flags, the session binds to one at restore or connect,
`connectAction` tells the connect button whether to install, choose or
connect, the choice is remembered, `forgetWallet()` clears it.
`useWalletChooser` and `WalletChooser` in `/react`. New error code
`wallet_choice`. Fee rate defaults to mempool.space's precise next-block
rate floored by the network's own minimum (`fetchFeeRate`, `fetchPreciseFees`,
`feeRateFrom`). Paired grants: a switch between a Legacy account and its
granted SegWit sibling keeps the identity and proof
(`accountChangeKeepsIdentity`); a real switch is re-proved with a quiet
connect (`connect({ quiet: true })`, no paired prompt). `lockOnEmptyReconcile`
session option. The SWR-backed hooks moved to their own entries
(`react/leader-polling`, `react/use-spendable-balance`) so a site without SWR can use `/react`.
Horizon adapter passes `sighashTypes` as the allowed set, which is what Horizon expects.
Broadcast for a wallet that cannot (`broadcastSignedTransaction`): a POST to the node, which
refuses GET, then mempool.space and Blockstream. Playwright end-to-end suite against the real XCP Wallet build, with Horizon discovery checks.
`useWalletMenu()` for the connected menu; `proofOnConnect` asks a wallet that grants
without proving to sign the connection proof (`createProofMessage`).
`state.accounts` and `switchAccount()`: Horizon grants every address at once, both
encodings of a key included; the pair is presented as a paired grant and a site can
offer a picker.
