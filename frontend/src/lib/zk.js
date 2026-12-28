import { ethers } from "ethers";
import { poseidon2, poseidon3 } from "poseidon-lite";
import { CIRCUIT_URLS, MERKLE_DEPTH, R } from "./constants";

const assetCache = {
  mintWasm: null,
  mintZkey: null,
  spendWasm: null,
  spendZkey: null,
  spendVkey: null,
  mintVkey: null,
  hopWasm: null,
  hopZkey: null,
  hopVkey: null,
};

let preloadPromise = null;

function getSnarkjs() {
  if (typeof window === "undefined" || !window.snarkjs) {
    throw new Error(
      "window.snarkjs not found. Make sure /snarkjs.min.js is loaded in index.html."
    );
  }
  return window.snarkjs;
}

async function fetchUint8Array(url) {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to fetch circuit artifact ${url} (HTTP ${res.status})`);
  }
  const buf = await res.arrayBuffer();
  return new Uint8Array(buf);
}

async function fetchJson(url) {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to fetch JSON ${url} (HTTP ${res.status})`);
  }
  return res.json();
}

/**
 * Preloads Mint, Spend, and Hop WASM/zkey/vkey assets into memory so all proving
 * and verification work completely offline without any network fetch.
 */
export function preloadCircuitAssets() {
  if (!preloadPromise) {
    preloadPromise = Promise.all([
      fetchUint8Array(CIRCUIT_URLS.mintWasm).then((d) => (assetCache.mintWasm = d)),
      fetchUint8Array(CIRCUIT_URLS.mintZkey).then((d) => (assetCache.mintZkey = d)),
      fetchUint8Array(CIRCUIT_URLS.spendWasm).then((d) => (assetCache.spendWasm = d)),
      fetchUint8Array(CIRCUIT_URLS.spendZkey).then((d) => (assetCache.spendZkey = d)),
      fetchUint8Array(CIRCUIT_URLS.hopWasm).then((d) => (assetCache.hopWasm = d)),
      fetchUint8Array(CIRCUIT_URLS.hopZkey).then((d) => (assetCache.hopZkey = d)),
      fetchJson(CIRCUIT_URLS.mintVkey).then((d) => (assetCache.mintVkey = d)),
      fetchJson(CIRCUIT_URLS.spendVkey).then((d) => (assetCache.spendVkey = d)),
      fetchJson(CIRCUIT_URLS.hopVkey).then((d) => (assetCache.hopVkey = d)),
    ]).catch((err) => {
      preloadPromise = null;
      throw err;
    });
  }
  return preloadPromise;
}

export function randomFieldElement() {
  const bytes = new Uint8Array(31);
  let val = 0n;
  while (val === 0n) {
    crypto.getRandomValues(bytes);
    let hex = "0x";
    for (let i = 0; i < bytes.length; i++) {
      hex += bytes[i].toString(16).padStart(2, "0");
    }
    val = BigInt(hex) % R;
  }
  return val;
}

export function randomNonce() {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let hex = "0x";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  const val = BigInt(hex);
  return (val === 0n ? 1n : val).toString();
}

export function addressToField(addr) {
  return BigInt(ethers.getAddress(addr));
}

export function computeCommitment(s, a, b) {
  return poseidon3([BigInt(s), BigInt(a), BigInt(b)]);
}

export function computeNullifier(s, C) {
  return poseidon2([BigInt(s), BigInt(C)]);
}

export function computeChallengeX(recipient, nonce) {
  const normalized = ethers.getAddress(recipient);
  const hashHex = ethers.solidityPackedKeccak256(
    ["address", "uint256"],
    [normalized, BigInt(nonce)]
  );
  return BigInt(hashHex) % R;
}

export function computeHop0ChallengeX(hopCommit, nonce0) {
  const hashHex = ethers.solidityPackedKeccak256(
    ["string", "uint256", "uint256"],
    ["HOP0", BigInt(hopCommit), BigInt(nonce0)]
  );
  return BigInt(hashHex) % R;
}

export function computeY(a, x, b) {
  return (BigInt(a) * BigInt(x) + BigInt(b)) % R;
}

/**
 * Local Poseidon Incremental Merkle Tree (DEPTH = 8, zero leaf = 0n).
 * Matches OfflineCash.sol (PoseidonT3), circuits/spend.circom, and circuits/hop.circom bit-for-bit.
 */
export function buildMerkleTree(leaves, depth = MERKLE_DEPTH) {
  const zeros = [0n];
  for (let i = 1; i <= depth; i++) {
    zeros.push(poseidon2([zeros[i - 1], zeros[i - 1]]));
  }

  const layers = [leaves.map((leaf) => BigInt(leaf))];

  for (let level = 0; level < depth; level++) {
    const prev = layers[level];
    const nextLen = Math.ceil(prev.length / 2);
    const next = [];
    for (let i = 0; i < nextLen; i++) {
      const left = prev[2 * i] !== undefined ? prev[2 * i] : zeros[level];
      const right = prev[2 * i + 1] !== undefined ? prev[2 * i + 1] : zeros[level];
      next.push(poseidon2([left, right]));
    }
    layers.push(next);
  }

  const root = layers[depth].length > 0 ? layers[depth][0] : zeros[depth];
  return { root, zeros, layers, depth };
}

/**
 * Computes { root, pathElements, pathIndices } for a given leafIndex completely offline.
 */
export function getMerkleProof(leaves, leafIndex, depth = MERKLE_DEPTH) {
  if (!Number.isInteger(leafIndex) || leafIndex < 0 || leafIndex >= leaves.length) {
    throw new Error(
      `Leaf #${leafIndex} not found in local Merkle tree (total leaves: ${leaves.length}). Sync the tree online first.`
    );
  }

  const { root, zeros, layers } = buildMerkleTree(leaves, depth);
  const pathElements = [];
  const pathIndices = [];
  let idx = leafIndex;

  for (let level = 0; level < depth; level++) {
    const isRight = idx % 2 === 1;
    const siblingIdx = isRight ? idx - 1 : idx + 1;
    const sibling =
      layers[level][siblingIdx] !== undefined
        ? layers[level][siblingIdx]
        : zeros[level];

    pathElements.push(sibling.toString());
    pathIndices.push(isRight ? 1 : 0);
    idx = Math.floor(idx / 2);
  }

  return {
    root: root.toString(),
    pathElements,
    pathIndices,
  };
}

export async function exportSolidityProof(proof, publicSignals) {
  const snarkjs = getSnarkjs();
  const calldata = await snarkjs.groth16.exportSolidityCallData(
    proof,
    publicSignals
  );
  const [pA, pB, pC, pubSignals] = JSON.parse("[" + calldata + "]");
  return { pA, pB, pC, pubSignals };
}

export async function generateMintProofInBrowser({ s, a, b, C }) {
  await preloadCircuitAssets();
  const snarkjs = getSnarkjs();

  const t0 = performance.now();
  const { proof, publicSignals } = await snarkjs.groth16.fullProve(
    {
      s: BigInt(s).toString(),
      a: BigInt(a).toString(),
      b: BigInt(b).toString(),
      C: BigInt(C).toString(),
    },
    assetCache.mintWasm.slice(),
    assetCache.mintZkey.slice()
  );
  const elapsedMs = Math.round(performance.now() - t0);
  const solidity = await exportSolidityProof(proof, publicSignals);

  return { proof, publicSignals, solidity, elapsedMs };
}

/**
 * Reuses mint_final.zkey to prove idCommit = Poseidon(3)([idSecret, idSalt, b1]) for registerIdentity.
 */
export async function generateIdentityProofInBrowser({
  idSecret,
  idSalt,
  b1,
  idCommit,
}) {
  return generateMintProofInBrowser({
    s: idSecret,
    a: idSalt,
    b: b1,
    C: idCommit,
  });
}

export async function generateSpendProofInBrowser({
  s,
  a,
  b,
  root,
  nullifier,
  x,
  y,
  pathElements,
  pathIndices,
}) {
  await preloadCircuitAssets();
  const snarkjs = getSnarkjs();

  const t0 = performance.now();
  const { proof, publicSignals } = await snarkjs.groth16.fullProve(
    {
      s: BigInt(s).toString(),
      a: BigInt(a).toString(),
      b: BigInt(b).toString(),
      pathElements: pathElements.map((e) => BigInt(e).toString()),
      pathIndices: pathIndices.map((i) => String(i)),
      root: BigInt(root).toString(),
      nullifier: BigInt(nullifier).toString(),
      x: BigInt(x).toString(),
      y: BigInt(y).toString(),
    },
    assetCache.spendWasm.slice(),
    assetCache.spendZkey.slice()
  );
  const elapsedMs = Math.round(performance.now() - t0);

  return { proof, publicSignals, elapsedMs };
}

export async function generateHopProofInBrowser({
  idSecret,
  idSalt,
  b1,
  idPathElements,
  idPathIndices,
  hopSalt,
  a1,
  idRoot,
  hopCommit,
  x1,
  y1,
}) {
  await preloadCircuitAssets();
  const snarkjs = getSnarkjs();

  const t0 = performance.now();
  const { proof, publicSignals } = await snarkjs.groth16.fullProve(
    {
      idSecret: BigInt(idSecret).toString(),
      idSalt: BigInt(idSalt).toString(),
      b1: BigInt(b1).toString(),
      idPathElements: idPathElements.map((e) => BigInt(e).toString()),
      idPathIndices: idPathIndices.map((i) => String(i)),
      hopSalt: BigInt(hopSalt).toString(),
      a1: BigInt(a1).toString(),
      idRoot: BigInt(idRoot).toString(),
      hopCommit: BigInt(hopCommit).toString(),
      x1: BigInt(x1).toString(),
      y1: BigInt(y1).toString(),
    },
    assetCache.hopWasm.slice(),
    assetCache.hopZkey.slice()
  );
  const elapsedMs = Math.round(performance.now() - t0);

  return { proof, publicSignals, elapsedMs };
}

/**
 * Computes offline epoch expiration status for a cached Merkle root entry using
 * cached epoch parameters and the local device clock (Date.now()).
 * Note: In localhost Hardhat sandbox mode, if EVM time was fast-forwarded via
 * evm_increaseTime by > 1 hour ahead of wall time at sync, that offset is added.
 */
export function resolveRootExpiryInfo({
  matchedRoot,
  epochParams = null,
  isLocalhost = false,
  nowMs = Date.now(),
}) {
  const localNowSec = Math.floor(nowMs / 1000);
  let effectiveNowSec = localNowSec;
  if (
    isLocalhost &&
    epochParams &&
    Number.isFinite(Number(epochParams.blockTimestamp)) &&
    Number.isFinite(Number(epochParams.syncedAtLocalSec))
  ) {
    const offset =
      Number(epochParams.blockTimestamp) - Number(epochParams.syncedAtLocalSec);
    if (offset > 3600) {
      effectiveNowSec = localNowSec + offset;
    }
  }

  const epoch =
    matchedRoot && matchedRoot.epoch !== undefined && matchedRoot.epoch !== null
      ? Number(matchedRoot.epoch)
      : null;

  let expiresAt = null;
  if (
    matchedRoot &&
    Number.isFinite(Number(matchedRoot.expiresAt)) &&
    Number(matchedRoot.expiresAt) > 0
  ) {
    expiresAt = Number(matchedRoot.expiresAt);
  } else if (
    epoch !== null &&
    epochParams &&
    Number.isFinite(Number(epochParams.deployTime)) &&
    Number.isFinite(Number(epochParams.epochDuration)) &&
    Number.isFinite(Number(epochParams.claimWindow))
  ) {
    expiresAt =
      Number(epochParams.deployTime) +
      (epoch + 1) * Number(epochParams.epochDuration) +
      Number(epochParams.claimWindow);
  }

  const expiryKnown = expiresAt !== null;
  const isExpired = expiryKnown ? effectiveNowSec > expiresAt : false;
  const notExpired = expiryKnown && !isExpired;
  const secondsRemaining = expiryKnown
    ? Math.max(0, expiresAt - effectiveNowSec)
    : null;

  return {
    epoch,
    expiresAt,
    checkedAtSec: effectiveNowSec,
    localNowSec,
    expiryKnown,
    isExpired,
    notExpired,
    secondsRemaining,
  };
}

/**
 * Checks an incoming offline check against the device's local database of already
 * accepted nullifiers (stored in localStorage) to reject replays and flag
 * on-the-spot double-spend attempts.
 */
export function checkLocalNullifierDb(seenRecords = [], incoming) {
  const records = Array.isArray(seenRecords) ? seenRecords : [];
  const sameNullifier = records.filter(
    (r) => String(r.nullifier) === String(incoming.nullifier)
  );

  if (sameNullifier.length === 0) {
    return {
      status: "fresh",
      ok: true,
      subtype: null,
      conflictRecord: null,
      message: "Nullifier has not been accepted on this device before.",
    };
  }

  if (incoming.kind === "direct") {
    const exact = sameNullifier.find(
      (r) =>
        r.kind === "direct" &&
        String(r.challenge) === String(incoming.challenge)
    );
    if (exact) {
      return {
        status: "replay",
        ok: false,
        subtype: "direct_replay",
        conflictRecord: exact,
        message:
          "Duplicate check rejected (Replay): this exact check (same nullifier and challenge) was already accepted locally.",
      };
    }
    return {
      status: "double_spend",
      ok: false,
      subtype: "direct_double_spend",
      conflictRecord: sameNullifier[0],
      message:
        "DOUBLE-SPEND ATTEMPT DETECTED ON THE SPOT: this note nullifier was already accepted locally under a different challenge! Do NOT accept this payment offline.",
    };
  }

  if (incoming.kind === "chain") {
    const exact = sameNullifier.find(
      (r) =>
        r.kind === "chain" &&
        String(r.hop1Nullifier || "") === String(incoming.hop1Nullifier || "") &&
        String(r.hop1Challenge || "") === String(incoming.hop1Challenge || "")
    );
    if (exact) {
      return {
        status: "replay",
        ok: false,
        subtype: "chain_replay",
        conflictRecord: exact,
        message:
          "Duplicate 2-hop chain rejected (Replay): this exact chain check (same nullifier, hopCommit, and Hop-1 challenge) was already accepted locally.",
      };
    }

    const hop1Conflict = sameNullifier.find(
      (r) =>
        r.hop1Nullifier &&
        String(r.hop1Nullifier) === String(incoming.hop1Nullifier) &&
        r.hop1Challenge &&
        String(r.hop1Challenge) !== String(incoming.hop1Challenge)
    );
    if (hop1Conflict) {
      return {
        status: "double_spend",
        ok: false,
        subtype: "hop1_fork",
        conflictRecord: hop1Conflict,
        message:
          "DOUBLE-SPEND ATTEMPT DETECTED ON THE SPOT (Hop-1 Double-Forward): this hop1Nullifier (nullifier + hopCommit) was already accepted locally with a different Hop-1 challenge!",
      };
    }

    const hop0Conflict = sameNullifier.find(
      (r) => String(r.challenge) !== String(incoming.challenge)
    );
    if (hop0Conflict) {
      return {
        status: "double_spend",
        ok: false,
        subtype: "hop0_fork",
        conflictRecord: hop0Conflict,
        message:
          "DOUBLE-SPEND ATTEMPT DETECTED ON THE SPOT (Hop-0 Fork): this note nullifier was already accepted locally with a different Hop-0/direct challenge!",
      };
    }

    return {
      status: "replay",
      ok: false,
      subtype: "chain_hop0_replay",
      conflictRecord: sameNullifier[0],
      message:
        "Duplicate check rejected (Replay): this note nullifier and Hop-0 challenge were already accepted locally on this device.",
    };
  }

  // incoming.kind === "hop0"
  const exact = sameNullifier.find(
    (r) =>
      String(r.challenge) === String(incoming.challenge) &&
      String(r.hopCommit || "") === String(incoming.hopCommit || "")
  );
  if (exact) {
    return {
      status: "replay",
      ok: false,
      subtype: "hop0_replay",
      conflictRecord: exact,
      message:
        "Duplicate Hop-0 check rejected (Replay): this exact Hop-0 check was already accepted locally.",
    };
  }

  return {
    status: "double_spend",
    ok: false,
    subtype: "hop0_double_spend",
    conflictRecord: sameNullifier[0],
    message:
      "DOUBLE-SPEND ATTEMPT DETECTED ON THE SPOT: this note nullifier was already accepted locally under a different challenge!",
  };
}

/**
 * Fully offline verification of a direct 1-hop check:
 * { root, nullifier, recipient, nonce, y, proof }
 */
export async function verifyCheckOffline({
  check,
  expectedRecipient,
  expectedNonce,
  cachedRoots,
  epochParams = null,
  seenNullifiers = [],
  isLocalhost = false,
}) {
  await preloadCircuitAssets();
  const snarkjs = getSnarkjs();

  if (!check || typeof check !== "object") {
    throw new Error("Invalid check format (expected a JSON object).");
  }

  const requiredFields = ["root", "nullifier", "recipient", "nonce", "y", "proof"];
  for (const field of requiredFields) {
    if (check[field] === undefined || check[field] === null || check[field] === "") {
      throw new Error(`Check is missing required field "${field}".`);
    }
  }

  const normalizedCheckRecipient = ethers.getAddress(check.recipient);
  const normalizedExpectedRecipient = ethers.getAddress(expectedRecipient);

  const recipientMatch =
    normalizedCheckRecipient.toLowerCase() ===
    normalizedExpectedRecipient.toLowerCase();

  const hasExpectedNonce =
    expectedNonce !== undefined &&
    expectedNonce !== null &&
    String(expectedNonce).trim() !== "";

  const nonceMatch =
    hasExpectedNonce && String(check.nonce) === String(expectedNonce);

  const rootStr = BigInt(check.root).toString();
  const nullifierStr = BigInt(check.nullifier).toString();
  const yStr = BigInt(check.y).toString();
  const x = computeChallengeX(normalizedCheckRecipient, check.nonce);
  const xStr = x.toString();

  const matchedRoot = (cachedRoots || []).find(
    (item) => String(item.root) === rootStr
  );
  const rootInCache = Boolean(matchedRoot);
  const expiry = resolveRootExpiryInfo({
    matchedRoot,
    epochParams,
    isLocalhost,
  });
  const nullifierCheck = checkLocalNullifierDb(seenNullifiers, {
    kind: "direct",
    nullifier: nullifierStr,
    challenge: xStr,
  });

  const t0 = performance.now();
  let proofValid = false;
  let verifyError = null;
  try {
    proofValid = await snarkjs.groth16.verify(
      assetCache.spendVkey,
      [rootStr, nullifierStr, xStr, yStr],
      check.proof
    );
  } catch (err) {
    proofValid = false;
    verifyError = err?.message || String(err);
  }
  const verifyMs = Math.round(performance.now() - t0);

  return {
    kind: "direct",
    allPassed:
      recipientMatch &&
      nonceMatch &&
      rootInCache &&
      expiry.notExpired &&
      nullifierCheck.ok &&
      proofValid,
    recipientMatch,
    nonceMatch,
    hasExpectedNonce,
    rootInCache,
    epoch: expiry.epoch,
    expiresAt: expiry.expiresAt,
    expiryKnown: expiry.expiryKnown,
    isExpired: expiry.isExpired,
    notExpired: expiry.notExpired,
    checkedAtSec: expiry.checkedAtSec,
    nullifierCheck,
    proofValid,
    verifyError,
    verifyMs,
    root: rootStr,
    nullifier: nullifierStr,
    x: xStr,
    y: yStr,
    recipient: normalizedCheckRecipient,
    nonce: String(check.nonce),
  };
}

/**
 * Fully offline verification of a Hop-0 check sent from Alice to Bob for forwarding:
 * { type: "hop0", root, nullifier, hopCommit, nonce0, y0, proof }
 */
export async function verifyHop0CheckOffline({
  check,
  knownHopChallenges,
  cachedRoots,
  epochParams = null,
  seenNullifiers = [],
  isLocalhost = false,
}) {
  await preloadCircuitAssets();
  const snarkjs = getSnarkjs();

  if (!check || typeof check !== "object") {
    throw new Error("Invalid Hop-0 check format.");
  }

  const requiredFields = ["root", "nullifier", "hopCommit", "nonce0", "y0", "proof"];
  for (const field of requiredFields) {
    if (check[field] === undefined || check[field] === null || check[field] === "") {
      throw new Error(`Hop-0 check is missing required field "${field}".`);
    }
  }

  const rootStr = BigInt(check.root).toString();
  const nullifierStr = BigInt(check.nullifier).toString();
  const hopCommitStr = BigInt(check.hopCommit).toString();
  const nonce0Str = BigInt(check.nonce0).toString();
  const y0Str = BigInt(check.y0).toString();
  const hop1Nullifier = `${nullifierStr}:${hopCommitStr}`;

  const matchedChallenge = (knownHopChallenges || []).find(
    (ch) =>
      String(ch.hopCommit) === hopCommitStr && String(ch.nonce0) === nonce0Str
  );

  const challengeMatch = Boolean(matchedChallenge);
  const matchedRoot = (cachedRoots || []).find(
    (item) => String(item.root) === rootStr
  );
  const rootInCache = Boolean(matchedRoot);
  const expiry = resolveRootExpiryInfo({
    matchedRoot,
    epochParams,
    isLocalhost,
  });

  const x0 = computeHop0ChallengeX(hopCommitStr, nonce0Str);
  const x0Str = x0.toString();

  const nullifierCheck = checkLocalNullifierDb(seenNullifiers, {
    kind: "hop0",
    nullifier: nullifierStr,
    challenge: x0Str,
    hopCommit: hopCommitStr,
    hop1Nullifier,
  });

  const t0 = performance.now();
  let proofValid = false;
  let verifyError = null;
  try {
    proofValid = await snarkjs.groth16.verify(
      assetCache.spendVkey,
      [rootStr, nullifierStr, x0Str, y0Str],
      check.proof
    );
  } catch (err) {
    proofValid = false;
    verifyError = err?.message || String(err);
  }
  const verifyMs = Math.round(performance.now() - t0);

  return {
    allPassed:
      challengeMatch &&
      rootInCache &&
      expiry.notExpired &&
      nullifierCheck.ok &&
      proofValid,
    challengeMatch,
    matchedChallenge: matchedChallenge || null,
    rootInCache,
    epoch: expiry.epoch,
    expiresAt: expiry.expiresAt,
    expiryKnown: expiry.expiryKnown,
    isExpired: expiry.isExpired,
    notExpired: expiry.notExpired,
    checkedAtSec: expiry.checkedAtSec,
    hop1Nullifier,
    nullifierCheck,
    proofValid,
    verifyError,
    verifyMs,
    root: rootStr,
    nullifier: nullifierStr,
    hopCommit: hopCommitStr,
    nonce0: nonce0Str,
    x0: x0Str,
    y0: y0Str,
  };
}

/**
 * Fully offline verification of a 2-hop chain check received by Charlie/Dave:
 * { type: "chain", hop0: { root, nullifier, hopCommit, nonce0, y0, proof }, hop1: { idRoot, recipient, nonce1, y1, proof } }
 */
export async function verifyChainCheckOffline({
  check,
  expectedRecipient,
  expectedNonce,
  cachedRoots,
  cachedIdRoots,
  epochParams = null,
  seenNullifiers = [],
  isLocalhost = false,
}) {
  await preloadCircuitAssets();
  const snarkjs = getSnarkjs();

  if (!check || check.type !== "chain" || !check.hop0 || !check.hop1) {
    throw new Error('Invalid 2-hop chain check format (expected { type: "chain", hop0, hop1 }).');
  }

  const { hop0, hop1 } = check;
  for (const f of ["root", "nullifier", "hopCommit", "nonce0", "y0", "proof"]) {
    if (hop0[f] === undefined || hop0[f] === null || hop0[f] === "") {
      throw new Error(`hop0 is missing required field "${f}".`);
    }
  }
  for (const f of ["idRoot", "recipient", "nonce1", "y1", "proof"]) {
    if (hop1[f] === undefined || hop1[f] === null || hop1[f] === "") {
      throw new Error(`hop1 is missing required field "${f}".`);
    }
  }

  const normalizedCheckRecipient = ethers.getAddress(hop1.recipient);
  const normalizedExpectedRecipient = ethers.getAddress(expectedRecipient);

  const recipientMatch =
    normalizedCheckRecipient.toLowerCase() ===
    normalizedExpectedRecipient.toLowerCase();

  const hasExpectedNonce =
    expectedNonce !== undefined &&
    expectedNonce !== null &&
    String(expectedNonce).trim() !== "";

  const nonceMatch =
    hasExpectedNonce && String(hop1.nonce1) === String(expectedNonce);

  const rootStr = BigInt(hop0.root).toString();
  const nullifierStr = BigInt(hop0.nullifier).toString();
  const hopCommitStr = BigInt(hop0.hopCommit).toString();
  const nonce0Str = BigInt(hop0.nonce0).toString();
  const y0Str = BigInt(hop0.y0).toString();
  const hop1Nullifier = `${nullifierStr}:${hopCommitStr}`;

  const idRootStr = BigInt(hop1.idRoot).toString();
  const nonce1Str = BigInt(hop1.nonce1).toString();
  const y1Str = BigInt(hop1.y1).toString();

  const x0Str = computeHop0ChallengeX(hopCommitStr, nonce0Str).toString();
  const x1Str = computeChallengeX(normalizedCheckRecipient, nonce1Str).toString();

  const matchedRoot = (cachedRoots || []).find(
    (item) => String(item.root) === rootStr
  );
  const matchedIdRoot = (cachedIdRoots || []).find(
    (item) => String(item.root) === idRootStr
  );
  const rootInCache = Boolean(matchedRoot);
  const idRootInCache = Boolean(matchedIdRoot);

  const noteExpiry = resolveRootExpiryInfo({
    matchedRoot,
    epochParams,
    isLocalhost,
  });
  const idExpiry = resolveRootExpiryInfo({
    matchedRoot: matchedIdRoot,
    epochParams,
    isLocalhost,
  });

  const epochMatch =
    noteExpiry.epoch !== null &&
    idExpiry.epoch !== null &&
    noteExpiry.epoch === idExpiry.epoch;
  const expiryKnown = noteExpiry.expiryKnown && idExpiry.expiryKnown;
  const isExpired = noteExpiry.isExpired || idExpiry.isExpired;
  const notExpired = noteExpiry.notExpired && idExpiry.notExpired;
  const expiresAt =
    noteExpiry.expiresAt !== null && idExpiry.expiresAt !== null
      ? Math.min(noteExpiry.expiresAt, idExpiry.expiresAt)
      : noteExpiry.expiresAt ?? idExpiry.expiresAt;

  const nullifierCheck = checkLocalNullifierDb(seenNullifiers, {
    kind: "chain",
    nullifier: nullifierStr,
    challenge: x0Str,
    hopCommit: hopCommitStr,
    hop1Nullifier,
    hop1Challenge: x1Str,
  });

  const t0 = performance.now();
  let hop0Valid = false;
  let hop0Error = null;
  try {
    hop0Valid = await snarkjs.groth16.verify(
      assetCache.spendVkey,
      [rootStr, nullifierStr, x0Str, y0Str],
      hop0.proof
    );
  } catch (err) {
    hop0Valid = false;
    hop0Error = err?.message || String(err);
  }
  const hop0Ms = Math.round(performance.now() - t0);

  const t1 = performance.now();
  let hop1Valid = false;
  let hop1Error = null;
  try {
    hop1Valid = await snarkjs.groth16.verify(
      assetCache.hopVkey,
      [idRootStr, hopCommitStr, x1Str, y1Str],
      hop1.proof
    );
  } catch (err) {
    hop1Valid = false;
    hop1Error = err?.message || String(err);
  }
  const hop1Ms = Math.round(performance.now() - t1);

  return {
    kind: "chain",
    allPassed:
      recipientMatch &&
      nonceMatch &&
      rootInCache &&
      idRootInCache &&
      epochMatch &&
      notExpired &&
      nullifierCheck.ok &&
      hop0Valid &&
      hop1Valid,
    recipientMatch,
    nonceMatch,
    hasExpectedNonce,
    rootInCache,
    idRootInCache,
    noteEpoch: noteExpiry.epoch,
    idEpoch: idExpiry.epoch,
    epochMatch,
    noteExpiresAt: noteExpiry.expiresAt,
    idExpiresAt: idExpiry.expiresAt,
    expiresAt,
    expiryKnown,
    isExpired,
    notExpired,
    checkedAtSec: noteExpiry.checkedAtSec,
    hop1Nullifier,
    nullifierCheck,
    hop0Valid,
    hop1Valid,
    hop0Error,
    hop1Error,
    hop0Ms,
    hop1Ms,
    verifyMs: hop0Ms + hop1Ms,
    root: rootStr,
    nullifier: nullifierStr,
    hopCommit: hopCommitStr,
    nonce0: nonce0Str,
    x0: x0Str,
    y0: y0Str,
    idRoot: idRootStr,
    recipient: normalizedCheckRecipient,
    nonce1: nonce1Str,
    x1: x1Str,
    y1: y1Str,
  };
}
