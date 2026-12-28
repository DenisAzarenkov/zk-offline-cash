import { ethers } from "ethers";
import {
  ACCOUNTS,
  DEFAULT_NETWORK,
  NETWORKS,
  OFFLINE_CASH_ABI,
  findAccountByAddress,
} from "./constants";
import { loadSelectedNetwork, saveSelectedNetwork } from "./storage";
import { getTestnetEthersSigner, getTestnetWalletState } from "./wallet";

let activeNetworkKey = loadSelectedNetwork(DEFAULT_NETWORK);
if (!NETWORKS[activeNetworkKey]) {
  activeNetworkKey = NETWORKS[DEFAULT_NETWORK]
    ? DEFAULT_NETWORK
    : Object.keys(NETWORKS)[0] || "localhost";
}

let manualOfflineMode = false;
let browserOfflineMode =
  typeof navigator !== "undefined" ? navigator.onLine === false : false;

let stats = {
  sent: 0,
  blocked: 0,
  lastMethod: null,
  lastStatus: null,
  lastTimestamp: null,
};

const listeners = new Set();

function isEffectivelyOffline() {
  return manualOfflineMode || browserOfflineMode;
}

function emitStats() {
  const snapshot = {
    ...stats,
    manualOfflineMode,
    browserOfflineMode,
    offlineMode: isEffectivelyOffline(),
    networkKey: activeNetworkKey,
  };
  listeners.forEach((cb) => cb(snapshot));
}

if (typeof window !== "undefined") {
  window.addEventListener("offline", () => {
    browserOfflineMode = true;
    emitStats();
  });
  window.addEventListener("online", () => {
    browserOfflineMode = false;
    emitStats();
  });
}

function extractMethod(payload) {
  if (Array.isArray(payload)) {
    return payload.map((p) => p?.method || "batch").join(",");
  }
  return payload?.method || "rpc_call";
}

class GuardedJsonRpcProvider extends ethers.JsonRpcProvider {
  async _send(payload) {
    const method = extractMethod(payload);
    if (isEffectivelyOffline()) {
      stats = {
        ...stats,
        blocked: stats.blocked + 1,
        lastMethod: method,
        lastStatus: "BLOCKED",
        lastTimestamp: Date.now(),
      };
      emitStats();
      const reason = browserOfflineMode
        ? "browser is offline / Airplane Mode active"
        : "simulated OFFLINE mode enabled";
      throw new Error(
        `[OFFLINE] RPC call "${method}" physically blocked (${reason}).`
      );
    }

    stats = {
      ...stats,
      sent: stats.sent + 1,
      lastMethod: method,
      lastStatus: "SENT",
      lastTimestamp: Date.now(),
    };
    emitStats();
    return super._send(payload);
  }
}

const providersByNetwork = {};
const localhostWallets = {};

export function getActiveNetworkKey() {
  return activeNetworkKey;
}

export function getActiveNetworkConfig() {
  const raw = NETWORKS[activeNetworkKey] || NETWORKS.localhost || {};
  const offlineCashAddress = raw.addresses?.OfflineCash || "";
  return {
    key: activeNetworkKey,
    name: raw.name || activeNetworkKey,
    chainId: Number(raw.chainId || 31337),
    rpcUrl: raw.rpcUrl || "http://127.0.0.1:8545",
    explorerUrl: raw.explorerUrl || "",
    noteValueWei: BigInt(raw.noteValueWei || "10000000000000000"),
    noteValueEth: raw.noteValueEth || "0.01",
    deployBlock: Number(raw.deployBlock || 0),
    deployedAt: raw.deployedAt || null,
    addresses: raw.addresses || {},
    offlineCashAddress,
    deployed: Boolean(offlineCashAddress && ethers.isAddress(offlineCashAddress)),
    isLocalhost: activeNetworkKey === "localhost",
  };
}

export function setActiveNetwork(networkKey) {
  if (!NETWORKS[networkKey]) {
    throw new Error(`Unknown network: ${networkKey}`);
  }
  activeNetworkKey = networkKey;
  saveSelectedNetwork(networkKey);
  emitStats();
  return getActiveNetworkConfig();
}

export function getTxExplorerUrl(txHash) {
  const cfg = getActiveNetworkConfig();
  if (!cfg.explorerUrl || !txHash) return null;
  return `${cfg.explorerUrl.replace(/\/$/, "")}/tx/${txHash}`;
}

export function setOfflineMode(enabled) {
  manualOfflineMode = Boolean(enabled);
  emitStats();
}

export function getOfflineMode() {
  return isEffectivelyOffline();
}

export function getRpcStats() {
  return {
    ...stats,
    manualOfflineMode,
    browserOfflineMode,
    offlineMode: isEffectivelyOffline(),
    networkKey: activeNetworkKey,
  };
}

export function subscribeRpcStats(callback) {
  listeners.add(callback);
  callback(getRpcStats());
  return () => listeners.delete(callback);
}

export function getProvider(networkKey = activeNetworkKey) {
  if (!providersByNetwork[networkKey]) {
    const raw = NETWORKS[networkKey];
    if (!raw) throw new Error(`Unknown network: ${networkKey}`);
    const staticNet = ethers.Network.from(Number(raw.chainId));
    providersByNetwork[networkKey] = new GuardedJsonRpcProvider(
      raw.rpcUrl,
      staticNet,
      { staticNetwork: true }
    );
  }
  return providersByNetwork[networkKey];
}

export function getLocalhostWallet(accountId) {
  const provider = getProvider("localhost");
  if (!localhostWallets[accountId]) {
    const acc = ACCOUNTS[accountId];
    if (!acc) throw new Error(`Unknown localhost account: ${accountId}`);
    localhostWallets[accountId] = new ethers.Wallet(acc.privateKey, provider);
  }
  return localhostWallets[accountId];
}

/**
 * Returns read-only OfflineCash contract bound to active network provider.
 */
export function getOfflineCashReadContract() {
  const cfg = getActiveNetworkConfig();
  if (!cfg.deployed) {
    throw new Error(
      `OfflineCash contract is not deployed on "${cfg.name}" yet. Run: npx hardhat run scripts/deploy.js --network ${cfg.key}`
    );
  }
  return new ethers.Contract(
    cfg.offlineCashAddress,
    OFFLINE_CASH_ABI,
    getProvider(cfg.key)
  );
}

/**
 * Returns signer-bound OfflineCash contract:
 * - On localhost: uses built-in Hardhat account (accountId)
 * - On Base Sepolia: uses Burner Wallet or MetaMask signer (blocks if offline!)
 */
export async function getOfflineCashSignerContract(accountId = "alice") {
  if (isEffectivelyOffline()) {
    stats = {
      ...stats,
      blocked: stats.blocked + 1,
      lastMethod: "eth_sendTransaction",
      lastStatus: "BLOCKED",
      lastTimestamp: Date.now(),
    };
    emitStats();
    throw new Error(
      "[OFFLINE] Transaction broadcasting is physically blocked while in offline mode."
    );
  }

  const cfg = getActiveNetworkConfig();
  if (!cfg.deployed) {
    throw new Error(
      `OfflineCash contract is not deployed on "${cfg.name}" yet. Run: npx hardhat run scripts/deploy.js --network ${cfg.key}`
    );
  }

  const provider = getProvider(cfg.key);
  const signer = cfg.isLocalhost
    ? getLocalhostWallet(accountId)
    : await getTestnetEthersSigner(provider);

  return new ethers.Contract(cfg.offlineCashAddress, OFFLINE_CASH_ABI, signer);
}

/**
 * Chunked eth_getLogs query (<= 5000 blocks per request) so Base Sepolia public RPC
 * never rejects requests due to block range limits.
 */
export async function queryFilterChunked(
  contract,
  filter,
  fromBlock = null,
  toBlock = "latest",
  chunkSize = 4999
) {
  const cfg = getActiveNetworkConfig();
  const provider = getProvider(cfg.key);
  const start = Math.max(0, Number(fromBlock !== null ? fromBlock : cfg.deployBlock || 0));
  const end =
    toBlock === "latest" || toBlock === null
      ? Number(await provider.getBlockNumber())
      : Number(toBlock);

  if (end < start) return [];

  const allEvents = [];
  for (let from = start; from <= end; from += chunkSize) {
    const to = Math.min(from + chunkSize - 1, end);
    const chunk = await contract.queryFilter(filter, from, to);
    allEvents.push(...chunk);
  }
  return allEvents;
}

export function formatDurationSec(totalSeconds) {
  const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  if (sec === 0) return "0m (ready)";
  const days = Math.floor(sec / 86400);
  const hours = Math.floor((sec % 86400) / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0 || days > 0) parts.push(`${hours}h`);
  parts.push(`${mins}m`);
  return parts.join(" ");
}

export async function fetchEpochInfo() {
  const cfg = getActiveNetworkConfig();
  const provider = getProvider(cfg.key);
  const contract = getOfflineCashReadContract();

  const [
    epochBn,
    deployTimeBn,
    epochDurationBn,
    claimWindowBn,
    withdrawDelayBn,
    noteValueWei,
    latestBlock,
  ] = await Promise.all([
    contract.currentEpoch(),
    contract.deployTime(),
    contract.EPOCH_DURATION(),
    contract.CLAIM_WINDOW(),
    contract.WITHDRAW_DELAY(),
    contract.NOTE_VALUE(),
    provider.getBlock("latest"),
  ]);

  const currentEpoch = Number(epochBn);
  const deployTime = Number(deployTimeBn);
  const epochDuration = Number(epochDurationBn);
  const claimWindow = Number(claimWindowBn);
  const withdrawDelay = Number(withdrawDelayBn);
  const blockTimestamp = Number(
    latestBlock?.timestamp || Math.floor(Date.now() / 1000)
  );

  const epochEndsAt = deployTime + (currentEpoch + 1) * epochDuration;
  const epochExpiresAt = epochEndsAt + claimWindow;
  const secondsLeftInEpoch = Math.max(0, epochEndsAt - blockTimestamp);

  return {
    currentEpoch,
    deployTime,
    epochDuration,
    claimWindow,
    withdrawDelay,
    noteValueWei,
    noteValueEth: ethers.formatEther(noteValueWei),
    blockTimestamp,
    epochEndsAt,
    epochExpiresAt,
    secondsLeftInEpoch,
  };
}

/**
 * Hardhat dev helper (localhost only): fast-forwards EVM time and mines a block.
 */
export async function advanceHardhatTime(days) {
  const cfg = getActiveNetworkConfig();
  if (!cfg.isLocalhost) {
    throw new Error("Time fast-forward is only available on the local Hardhat network.");
  }
  const provider = getProvider("localhost");
  const seconds = Math.floor(days * 86400);
  await provider.send("evm_increaseTime", [seconds]);
  await provider.send("evm_mine", []);
}

export async function fetchAccountBalances(address, epoch = 0) {
  const cfg = getActiveNetworkConfig();
  const provider = getProvider(cfg.key);

  // Always fetch ETH balance even if contract isn't deployed yet on Base Sepolia
  const ethBalance = await provider.getBalance(address);
  if (!cfg.deployed) {
    return {
      ethWei: ethBalance,
      ethFormatted: ethers.formatEther(ethBalance),
      bondWei: 0n,
      bondFormatted: "0",
      availableBondWei: 0n,
      availableBondFormatted: "0",
      coverageWei: 0n,
      coverageFormatted: "0",
      mintedNotesCount: 0,
      withdrawRequest: {
        amountWei: 0n,
        amountFormatted: "0",
        unlockTime: 0,
        active: false,
      },
    };
  }

  const contract = getOfflineCashReadContract();
  const [
    bondBalance,
    availableBond,
    coverageWei,
    mintedCount,
    withdrawReq,
  ] = await Promise.all([
    contract.bonds(address),
    contract.getAvailableBond(address),
    contract.getEffectiveCoverage(address),
    contract.mintedNotesInEpoch(address, epoch),
    contract.withdrawRequests(address),
  ]);

  return {
    ethWei: ethBalance,
    ethFormatted: ethers.formatEther(ethBalance),
    bondWei: bondBalance,
    bondFormatted: ethers.formatEther(bondBalance),
    availableBondWei: availableBond,
    availableBondFormatted: ethers.formatEther(availableBond),
    coverageWei,
    coverageFormatted: ethers.formatEther(coverageWei),
    mintedNotesCount: Number(mintedCount),
    withdrawRequest: {
      amountWei: withdrawReq.amount,
      amountFormatted: ethers.formatEther(withdrawReq.amount),
      unlockTime: Number(withdrawReq.unlockTime),
      active: withdrawReq.amount > 0n,
    },
  };
}

async function fetchEdgeState(contract, guarantorAddr, borrowerAddr) {
  const [fullWei, availWei, red] = await Promise.all([
    contract.vouchLimit(guarantorAddr, borrowerAddr),
    contract.getAvailableVouch(guarantorAddr, borrowerAddr),
    contract.vouchReductions(guarantorAddr, borrowerAddr),
  ]);

  return {
    wei: fullWei,
    formatted: ethers.formatEther(fullWei),
    availableWei: availWei,
    availableFormatted: ethers.formatEther(availWei),
    reduction: {
      active: Boolean(red.active),
      newLimitWei: red.newLimit,
      newLimitFormatted: ethers.formatEther(red.newLimit),
      unlockTime: Number(red.unlockTime),
    },
  };
}

async function fetchNodeState(contract, addr, epoch) {
  const [bondWei, availableBondWei, coverageWei, mintedCount, withdrawReq] =
    await Promise.all([
      contract.bonds(addr),
      contract.getAvailableBond(addr),
      contract.getEffectiveCoverage(addr),
      contract.mintedNotesInEpoch(addr, epoch),
      contract.withdrawRequests(addr),
    ]);

  return {
    address: addr,
    bondWei,
    bondFormatted: ethers.formatEther(bondWei),
    availableBondWei,
    availableBondFormatted: ethers.formatEther(availableBondWei),
    coverageWei,
    coverageFormatted: ethers.formatEther(coverageWei),
    mintedNotesCount: Number(mintedCount),
    withdrawRequest: {
      amountWei: withdrawReq.amount,
      amountFormatted: ethers.formatEther(withdrawReq.amount),
      unlockTime: Number(withdrawReq.unlockTime),
      active: withdrawReq.amount > 0n,
    },
  };
}

export async function fetchTrustGraphState(epoch = 0) {
  const cfg = getActiveNetworkConfig();
  const contract = getOfflineCashReadContract();
  const selfAddr = cfg.isLocalhost ? null : getTestnetWalletState().address;

  const [slashStepEvents, doubleSpendEvents] = await Promise.all([
    queryFilterChunked(contract, contract.filters.CascadeSlashStep()),
    queryFilterChunked(contract, contract.filters.DoubleSpendSlashed()),
  ]);

  const slashSteps = slashStepEvents
    .map((ev, idx) => {
      const acc = findAccountByAddress(ev.args.slashedAccount, selfAddr);
      return {
        key: `${ev.transactionHash}-${ev.index ?? idx}`,
        nullifier: ev.args.nullifier.toString(),
        slashedAccount: ev.args.slashedAccount,
        accountId: acc ? acc.id : null,
        accountName: acc ? acc.name : "Participant",
        depth: Number(ev.args.depth),
        amountWei: ev.args.amount,
        amountFormatted: ethers.formatEther(ev.args.amount),
        blockNumber: ev.blockNumber,
        txHash: ev.transactionHash,
      };
    })
    .reverse();

  const doubleSpends = doubleSpendEvents
    .map((ev, idx) => {
      const cheaterAcc = findAccountByAddress(ev.args.cheater, selfAddr);
      const recAcc = findAccountByAddress(ev.args.recipient, selfAddr);
      return {
        key: `${ev.transactionHash}-${ev.index ?? idx}`,
        nullifier: ev.args.nullifier.toString(),
        cheater: ev.args.cheater,
        cheaterName: cheaterAcc ? cheaterAcc.name : "Participant",
        recipient: ev.args.recipient,
        recipientName: recAcc ? recAcc.name : "Recipient",
        paidFormatted: ethers.formatEther(ev.args.paidAmount),
        shortfallFormatted: ethers.formatEther(ev.args.shortfall),
        shortfallWei: ev.args.shortfall,
        blockNumber: ev.blockNumber,
        txHash: ev.transactionHash,
      };
    })
    .reverse();

  if (!cfg.isLocalhost) {
    // Public testnet mode: inspect active smartphone wallet + its on-chain guarantors
    const selfNode = await fetchNodeState(contract, selfAddr, epoch);
    const guarantorAddrs = await contract.getGuarantors(selfAddr);
    const guarantors = await Promise.all(
      guarantorAddrs.map(async (gAddr) => {
        const [node, edge] = await Promise.all([
          fetchNodeState(contract, gAddr, epoch),
          fetchEdgeState(contract, gAddr, selfAddr),
        ]);
        return { address: gAddr, node, edge };
      })
    );
    return {
      isLocalhost: false,
      selfNode,
      guarantors,
      slashSteps,
      doubleSpends,
    };
  }

  // Localhost sandbox mode: full 4-node Alice/Bob/Eve/Frank graph
  const aAddr = ACCOUNTS.alice.address;
  const bAddr = ACCOUNTS.bob.address;
  const eAddr = ACCOUNTS.eve.address;
  const fAddr = ACCOUNTS.frank.address;

  const [
    aliceNode,
    bobNode,
    eveNode,
    frankNode,
    eveToAlice,
    eveToBob,
    frankToEve,
    frankToAlice,
    frankToBob,
    eveToFrank,
  ] = await Promise.all([
    fetchNodeState(contract, aAddr, epoch),
    fetchNodeState(contract, bAddr, epoch),
    fetchNodeState(contract, eAddr, epoch),
    fetchNodeState(contract, fAddr, epoch),
    fetchEdgeState(contract, eAddr, aAddr),
    fetchEdgeState(contract, eAddr, bAddr),
    fetchEdgeState(contract, fAddr, eAddr),
    fetchEdgeState(contract, fAddr, aAddr),
    fetchEdgeState(contract, fAddr, bAddr),
    fetchEdgeState(contract, eAddr, fAddr),
  ]);

  return {
    isLocalhost: true,
    nodes: { alice: aliceNode, bob: bobNode, eve: eveNode, frank: frankNode },
    edges: {
      eveToAlice,
      eveToBob,
      frankToEve,
      frankToAlice,
      frankToBob,
      eveToFrank,
    },
    slashSteps,
    doubleSpends,
  };
}

export async function syncTreeLeavesFromChain() {
  const contract = getOfflineCashReadContract();
  const events = await queryFilterChunked(
    contract,
    contract.filters.NoteMinted()
  );

  const byEpochMap = new Map();
  for (const ev of events) {
    const epoch = Number(ev.args.epoch);
    const leafIndex = Number(ev.args.leafIndex);
    if (!byEpochMap.has(epoch)) byEpochMap.set(epoch, new Map());
    byEpochMap.get(epoch).set(leafIndex, {
      epoch,
      leafIndex,
      C: ev.args.C.toString(),
      newRoot: ev.args.newRoot.toString(),
      blockNumber: ev.blockNumber,
      txHash: ev.transactionHash,
    });
  }

  const byEpoch = {};
  let totalCount = 0;
  for (const [epoch, leafMap] of byEpochMap.entries()) {
    const sorted = Array.from(leafMap.values()).sort(
      (a, b) => a.leafIndex - b.leafIndex
    );
    byEpoch[epoch] = sorted;
    totalCount += sorted.length;
  }

  return { byEpoch, totalCount };
}

export async function syncKnownRootsFromChain() {
  const contract = getOfflineCashReadContract();
  const [events, deployTimeBn, epochDurationBn, claimWindowBn] =
    await Promise.all([
      queryFilterChunked(contract, contract.filters.NoteMinted()),
      contract.deployTime(),
      contract.EPOCH_DURATION(),
      contract.CLAIM_WINDOW(),
    ]);

  const deployTime = Number(deployTimeBn);
  const epochDuration = Number(epochDurationBn);
  const claimWindow = Number(claimWindowBn);

  const rootsMap = new Map();
  for (const ev of events) {
    const root = ev.args.newRoot.toString();
    const epoch = Number(ev.args.epoch);
    const expiresAt = deployTime + (epoch + 1) * epochDuration + claimWindow;
    rootsMap.set(root, {
      root,
      epoch,
      expiresAt,
      leafIndex: Number(ev.args.leafIndex),
      blockNumber: ev.blockNumber,
      txHash: ev.transactionHash,
    });
  }

  return Array.from(rootsMap.values()).sort(
    (a, b) => a.epoch - b.epoch || a.leafIndex - b.leafIndex
  );
}

export async function syncIdTreeLeavesFromChain() {
  const contract = getOfflineCashReadContract();
  const events = await queryFilterChunked(
    contract,
    contract.filters.IdentityRegistered()
  );

  const byEpochMap = new Map();
  for (const ev of events) {
    const epoch = Number(ev.args.epoch);
    const leafIndex = Number(ev.args.leafIndex);
    if (!byEpochMap.has(epoch)) byEpochMap.set(epoch, new Map());
    byEpochMap.get(epoch).set(leafIndex, {
      epoch,
      leafIndex,
      idCommit: ev.args.idCommit.toString(),
      newIdRoot: ev.args.newIdRoot.toString(),
      blockNumber: ev.blockNumber,
      txHash: ev.transactionHash,
    });
  }

  const byEpoch = {};
  let totalCount = 0;
  for (const [epoch, leafMap] of byEpochMap.entries()) {
    const sorted = Array.from(leafMap.values()).sort(
      (a, b) => a.leafIndex - b.leafIndex
    );
    byEpoch[epoch] = sorted;
    totalCount += sorted.length;
  }

  return { byEpoch, totalCount };
}

export async function syncKnownIdRootsFromChain() {
  const contract = getOfflineCashReadContract();
  const [events, deployTimeBn, epochDurationBn, claimWindowBn] =
    await Promise.all([
      queryFilterChunked(contract, contract.filters.IdentityRegistered()),
      contract.deployTime(),
      contract.EPOCH_DURATION(),
      contract.CLAIM_WINDOW(),
    ]);

  const deployTime = Number(deployTimeBn);
  const epochDuration = Number(epochDurationBn);
  const claimWindow = Number(claimWindowBn);

  const rootsMap = new Map();
  for (const ev of events) {
    const root = ev.args.newIdRoot.toString();
    const epoch = Number(ev.args.epoch);
    const expiresAt = deployTime + (epoch + 1) * epochDuration + claimWindow;
    rootsMap.set(root, {
      root,
      epoch,
      expiresAt,
      leafIndex: Number(ev.args.leafIndex),
      blockNumber: ev.blockNumber,
      txHash: ev.transactionHash,
    });
  }

  return Array.from(rootsMap.values()).sort(
    (a, b) => a.epoch - b.epoch || a.leafIndex - b.leafIndex
  );
}

export function formatTxError(err) {
  if (!err) return "Unknown error";
  if (err.reason) return err.reason;
  if (err.shortMessage) return err.shortMessage;
  if (err.message) return err.message;
  return String(err);
}
