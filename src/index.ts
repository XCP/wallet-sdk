/**
 * @xcp/wallet-sdk — core entry. Framework-free; no `window` reference.
 * Browser detection is `@xcp/wallet-sdk/web`; React bindings are
 * `@xcp/wallet-sdk/react`.
 */

export {
  type BitcoinNetwork,
  configureWalletSdk,
  DEFAULT_COUNTERPARTY_API_BASE,
  getCounterpartyApiBase,
  getNetwork,
  getStorage,
  type KeyValueStorage,
  type WalletSdkConfig,
} from "@/config";
export {
  all,
  type BalanceRow,
  fetchAddressBalances,
  fetchAddressMempool,
  fetchAssetBalance,
  fetchLastBlockIndex,
  fetchOpenOrders,
  fetchOrder,
  fetchPendingDebits,
  fetchPool,
  fetchPoolQuote,
  fetchTransaction,
  get,
  getResult,
  type MempoolEvent,
  type Order,
  type Page,
  type PendingAssetDebit,
  type PoolQuoteRow,
  type PoolRow,
  paginate,
  type Query,
  type ReadOptions,
  type TransactionRow,
} from "@/counterparty/api";
export { broadcastSignedTransaction } from "@/counterparty/broadcast";
export { fetchJson } from "@/counterparty/client";
export {
  feeRateFrom,
  fetchFeeRate,
  fetchPreciseFees,
  PRECISE_FEES_URL,
  type PreciseFees,
} from "@/counterparty/fees";
export { serializeComposeParams, serializeFeeRate, serializeQuoteQuantity } from "@/counterparty/params";
export {
  type BookOrder,
  cloneMarket,
  computePoolFill,
  computePoolInputForTargetPrice,
  computePoolOutput,
  type Fill,
  fillMarket,
  type MarketState,
  type MempoolQuote,
  OTHER_POOL_FEE_BPS,
  type PoolSide,
  quoteAfterMempool,
  XCP_POOL_FEE_BPS,
} from "@/counterparty/pool-quote";
export { counterpartyRelay, isRateLimited, RelayBudgetExhausted, relayingFetch } from "@/counterparty/relay";
export {
  canVerifyBip322,
  legacyMessageHash,
  type MessageSignatureVerdict,
  pubkeyFromBip322,
  verifyBip86RecoverableMessage,
  verifyBip322,
  verifyLegacyRecoverableMessage,
} from "@/crypto/bip322";
export { type ScureNetwork, scureNetwork } from "@/crypto/network";
export {
  fromWalletError,
  isReloadRequired,
  isWalletSdkError,
  RELOAD_REQUIRED_MESSAGE,
  WalletSdkError,
  type WalletSdkErrorCode,
} from "@/errors";
export * from "@/numeric";
export {
  ANY_ADDRESS,
  accountChangeKeepsIdentity,
  type CanSignPolicy,
  CHECKING_ADDRESS_ACCESS,
  connectionProofForIdentity,
  type WalletAddressAccess,
  walletAddressAccess,
} from "@/provider/address-access";
export {
  assertCommitAndRevealSupported,
  assertProviderCanSignPsbt,
  assertProviderCanSignPsbts,
  type IntentDescriber,
  listingPsbtBatchLimit,
  type MarketplaceBundleKind,
  type ProviderPsbtSigningCapabilities,
  type ProviderPsbtSigningMethodCapabilities,
  ProviderSigningCapabilityError,
  type ProviderSigningCapabilityErrorCode,
  parseProviderPsbtSigningCapabilities,
  psbtBundleLimit,
  SIGN_PSBTS_BUNDLE_LIMIT,
  supportsMarketplaceBundle,
} from "@/provider/capabilities";
export {
  COMMIT_INTENT,
  COMMIT_REVEAL_STANDARD,
  type CommitAndRevealParams,
  type CommitAndRevealResult,
  commitAndRevealRequest,
  finalizeCommitAndReveal,
  isRevealIntent,
  REVEAL_INTENT,
  REVEAL_MARKER_SCRIPT,
  readCommitAndRevealResult,
} from "@/provider/commit-reveal";
export {
  BTC_ADDRESS_REGEX,
  DISCONNECTED,
  UNAUTHORIZED,
  UNSUPPORTED_METHOD,
  USER_REJECTED,
} from "@/provider/constants";
export { friendlyError } from "@/provider/friendly-error";
export type { XcpMethod, XcpMethods, XcpParams, XcpRequest, XcpResult } from "@/provider/methods";
export {
  createProofMessage,
  PROOF_PREFIX,
  parseProofMessage,
  validateProof,
  verifyDeclaredConnectionSignature,
} from "@/provider/proof";
export {
  createSignInMessage,
  randomNonce,
  SIGN_IN_PREFIX,
  type SignInChallenge,
  type SignInSigner,
  signIn,
  type VerifySignInOptions,
  verifySignIn,
} from "@/provider/sign-in";
export type {
  ConnectionProof,
  ConnectResult,
  PsbtDeclaredFee,
  PsbtDeclaredFeeKind,
  SignPsbtParams,
  SignPsbtRequest,
  SignPsbtsRequest,
  WalletAddress,
  WalletAddresses,
  XcpProvider,
  XcpWalletEvents,
} from "@/provider/types";
export {
  type WalletAddressReport,
  type WalletFeatures,
  XcpWallet,
  type XcpWalletOptions,
} from "@/provider/wallet";
export { type CounterpartyApi, type CounterpartyReadOptions, createWalletSdk, type WalletSdk } from "@/sdk";
export {
  type ConnectAction,
  type ProofStatus,
  WALLET_CONNECTED_STORAGE_KEY,
  type WalletReadyState,
  WalletSession,
  type WalletSessionEvents,
  type WalletSessionOptions,
  type WalletSessionState,
} from "@/session";
export {
  type ComposedTransaction,
  type ComposeOptions,
  type ComposeParams,
  type ComposePhase,
  type ComposeReceipt,
  type ComposeSigner,
  type ComposeValue,
  composeAndBroadcast,
  composeFromUtxoAndBroadcast,
  describeComposeError,
  type Quantity,
  signComposedTransaction,
  sourcePublicKey,
  type TransactionSigner,
} from "@/transaction/compose";
export {
  msSinceLastSpend,
  type OwnTxOutput,
  pendingChangeInputs,
  recentlySpentUtxos,
  registerBroadcast,
} from "@/transaction/journal";
export { addressTransactionLockName, withAddressTransactionLock } from "@/transaction/lock";
export {
  dismissPending,
  invalidatePending,
  PENDING_STORAGE_KEY,
  type PendingItem,
  type PendingKind,
  type PendingSpend,
  pendingSpentRaw,
  readPending,
  readPendingServer,
  registerPending,
  subscribePending,
  sweepResolved,
  updatePending,
} from "@/transaction/pending";
export {
  addressScriptPubKey,
  ownTransactionOutputs,
  parseTxInputs,
  parseTxOutputs,
  type TxInput,
  type TxOutput,
} from "@/transaction/raw-tx";
export {
  forgetRememberedWallet,
  rememberedWallet,
  rememberWallet,
  WALLET_CHOICE_STORAGE_KEY,
} from "@/wallets/choice";
export type { WalletCandidate, WalletDescriptor, WalletId } from "@/wallets/descriptor";
