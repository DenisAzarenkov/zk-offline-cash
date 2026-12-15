const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { performance } = require("perf_hooks");
const hre = require("hardhat");
const snarkjs = require("snarkjs");
const { buildPoseidon, poseidonContract } = require("circomlibjs");

const { ethers } = hre;

const R =
  21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const DEPTH = 8;
const NOTE_VALUE = ethers.parseEther("0.01");
const HALF_NOTE = ethers.parseEther("0.005");
const PROVE_RUNS = 3;
const QR_CHUNK_SIZE = 450;

const ROOT_DIR = path.join(__dirname, "..");
const PUBLIC_CIRCUITS_DIR = path.join(ROOT_DIR, "frontend", "public", "circuits");
const BUILD_DIR = path.join(ROOT_DIR, "build");

function circuitPaths(name) {
  const publicWasm = path.join(PUBLIC_CIRCUITS_DIR, `${name}.wasm`);
  const publicZkey = path.join(PUBLIC_CIRCUITS_DIR, `${name}_final.zkey`);
  const publicVkey = path.join(PUBLIC_CIRCUITS_DIR, `${name}_vkey.json`);

  const buildWasm = path.join(BUILD_DIR, name, `${name}_js`, `${name}.wasm`);
  const buildZkey = path.join(BUILD_DIR, name, `${name}_final.zkey`);
  const buildVkey = path.join(BUILD_DIR, name, `${name}_vkey.json`);
  const buildR1cs = path.join(BUILD_DIR, name, `${name}.r1cs`);

  return {
    wasm: fs.existsSync(publicWasm) ? publicWasm : buildWasm,
    zkey: fs.existsSync(publicZkey) ? publicZkey : buildZkey,
    vkey: fs.existsSync(publicVkey) ? publicVkey : buildVkey,
    r1cs: fs.existsSync(buildR1cs) ? buildR1cs : null,
  };
}

function randomFieldElement() {
  let val = 0n;
  while (val === 0n) {
    val = BigInt("0x" + crypto.randomBytes(31).toString("hex")) % R;
  }
  return val;
}

// Matches frontend/src/lib/zk.js randomNonce() (96-bit random integer)
function randomNonce() {
  const val = BigInt("0x" + crypto.randomBytes(12).toString("hex"));
  return val === 0n ? 1n : val;
}

function addressToField(addr) {
  return BigInt(ethers.getAddress(addr));
}

function computeChallengeX(recipient, nonce) {
  const hashHex = ethers.solidityPackedKeccak256(
    ["address", "uint256"],
    [ethers.getAddress(recipient), BigInt(nonce)]
  );
  return BigInt(hashHex) % R;
}

function computeHop0ChallengeX(hopCommit, nonce0) {
  const hashHex = ethers.solidityPackedKeccak256(
    ["string", "uint256", "uint256"],
    ["HOP0", BigInt(hopCommit), BigInt(nonce0)]
  );
  return BigInt(hashHex) % R;
}

function computeY(a, x, b) {
  return (BigInt(a) * BigInt(x) + BigInt(b)) % R;
}

function buildMerkleTree(leaves, hash2, depth = DEPTH) {
  const zeros = [0n];
  for (let i = 1; i <= depth; i++) {
    zeros.push(hash2(zeros[i - 1], zeros[i - 1]));
  }

  const layers = [leaves.map((v) => BigInt(v))];
  for (let level = 0; level < depth; level++) {
    const prev = layers[level];
    const nextLen = Math.ceil(prev.length / 2);
    const next = [];
    for (let i = 0; i < nextLen; i++) {
      const left = prev[2 * i] !== undefined ? prev[2 * i] : zeros[level];
      const right = prev[2 * i + 1] !== undefined ? prev[2 * i + 1] : zeros[level];
      next.push(hash2(left, right));
    }
    layers.push(next);
  }

  const root = layers[depth].length > 0 ? layers[depth][0] : zeros[depth];

  function getProof(leafIndex) {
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

      pathElements.push(sibling);
      pathIndices.push(isRight ? 1 : 0);
      idx = Math.floor(idx / 2);
    }

    return { root, pathElements, pathIndices };
  }

  return { root, zeros, layers, getProof };
}

async function exportSolidityProof(proof, publicSignals) {
  const calldata = await snarkjs.groth16.exportSolidityCallData(
    proof,
    publicSignals
  );
  const [pA, pB, pC, pubSignals] = JSON.parse("[" + calldata + "]");
  return { pA, pB, pC, pubSignals };
}

async function inspectCircuitConstraints(name, paths) {
  const zkeyInfo = await snarkjs.zKey.exportJson(paths.zkey);
  const artifactSizes = {
    wasmBytes: fs.statSync(paths.wasm).size,
    zkeyBytes: fs.statSync(paths.zkey).size,
    vkeyBytes: fs.statSync(paths.vkey).size,
  };

  if (paths.r1cs) {
    const r1cs = await snarkjs.r1cs.exportJson(paths.r1cs);
    let nonLinear = 0;
    let linear = 0;
    for (const [A, B] of r1cs.constraints) {
      const aHasVar = Object.keys(A).some((k) => k !== "0");
      const bHasVar = Object.keys(B).some((k) => k !== "0");
      if (aHasVar && bHasVar) {
        nonLinear++;
      } else {
        linear++;
      }
    }

    return {
      name,
      nonLinear,
      linear,
      totalR1CS: r1cs.constraints.length,
      nVars: r1cs.nVars,
      nPubInputs: r1cs.nPubInputs,
      nPrvInputs: r1cs.nPrvInputs,
      domainSize: zkeyInfo.domainSize,
      ...artifactSizes,
    };
  }

  return {
    name,
    nonLinear: null,
    linear: null,
    totalR1CS: null,
    nVars: zkeyInfo.nVars,
    nPubInputs: zkeyInfo.nPublic,
    nPrvInputs: null,
    domainSize: zkeyInfo.domainSize,
    ...artifactSizes,
  };
}

function avg(arr) {
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

function fmtNum(n) {
  return Number(n).toLocaleString("en-US");
}

function fmtMs(ms) {
  return `${ms.toFixed(1)} ms`;
}

function fmtKB(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

async function deploySystem(deployer) {
  const Poseidon2Factory = new ethers.ContractFactory(
    poseidonContract.generateABI(2),
    poseidonContract.createCode(2),
    deployer
  );
  const poseidon2 = await Poseidon2Factory.deploy();
  const poseidon2Receipt = await poseidon2.deploymentTransaction().wait();

  const MintVerifier = await ethers.getContractFactory("MintVerifier");
  const mintVerifier = await MintVerifier.deploy();
  const mintVerifierReceipt = await mintVerifier.deploymentTransaction().wait();

  const SpendVerifier = await ethers.getContractFactory("SpendVerifier");
  const spendVerifier = await SpendVerifier.deploy();
  const spendVerifierReceipt = await spendVerifier.deploymentTransaction().wait();

  const HopVerifier = await ethers.getContractFactory("HopVerifier");
  const hopVerifier = await HopVerifier.deploy();
  const hopVerifierReceipt = await hopVerifier.deploymentTransaction().wait();

  const OfflineCash = await ethers.getContractFactory("OfflineCash");
  const offlineCash = await OfflineCash.deploy(
    await mintVerifier.getAddress(),
    await spendVerifier.getAddress(),
    await hopVerifier.getAddress(),
    await poseidon2.getAddress(),
    NOTE_VALUE
  );
  const offlineCashReceipt = await offlineCash.deploymentTransaction().wait();

  return {
    offlineCash,
    deployGas: {
      PoseidonT3: poseidon2Receipt.gasUsed,
      MintVerifier: mintVerifierReceipt.gasUsed,
      SpendVerifier: spendVerifierReceipt.gasUsed,
      HopVerifier: hopVerifierReceipt.gasUsed,
      OfflineCash: offlineCashReceipt.gasUsed,
    },
  };
}

async function main() {
  const cpus = os.cpus();
  const cpuModel = cpus && cpus.length > 0 ? cpus[0].model.trim() : "Unknown CPU";
  console.log("==========================================================================");
  console.log("  zk-offline-cash — Real Cryptographic & On-Chain Gas Benchmark");
  console.log("==========================================================================");
  console.log(`Environment : Node ${process.version} | ${os.platform()} ${os.arch()} | ${cpuModel} (${cpus.length} threads)`);
  console.log(`Solidity    : 0.8.24 (optimizer enabled, runs=200) | Hardhat local EVM`);
  console.log(`ZK Stack    : Circom 2.x + Groth16 (BN254) + Poseidon Merkle Trees (DEPTH=${DEPTH})`);
  console.log(`Proving avg : ${PROVE_RUNS} runs per circuit (after BN254 WASM curve initialization)\n`);

  const poseidon = await buildPoseidon();
  const hash2 = (l, r) => poseidon.F.toObject(poseidon([l, r]));
  const hash3 = (x, y, z) => poseidon.F.toObject(poseidon([x, y, z]));

  const mintPaths = circuitPaths("mint");
  const spendPaths = circuitPaths("spend");
  const hopPaths = circuitPaths("hop");

  const mintVkey = JSON.parse(fs.readFileSync(mintPaths.vkey, "utf8"));
  const spendVkey = JSON.parse(fs.readFileSync(spendPaths.vkey, "utf8"));
  const hopVkey = JSON.parse(fs.readFileSync(hopPaths.vkey, "utf8"));

  // -------------------------------------------------------------------------
  // 1. Circuit Constraints & Artifact Sizes
  // -------------------------------------------------------------------------
  const circuitStats = {
    mint: await inspectCircuitConstraints("mint", mintPaths),
    spend: await inspectCircuitConstraints("spend", spendPaths),
    hop: await inspectCircuitConstraints("hop", hopPaths),
  };

  // Pre-initialize BN254 WASM worker pool so mint doesn't absorb cold worker startup cost
  await snarkjs.curves.getCurveFromName("bn128");

  const [alice, bob, charlie, dave, eve, frank] = await ethers.getSigners();

  // -------------------------------------------------------------------------
  // 2. Real Proving & Local Verification Benchmarks (mint, spend, hop)
  // -------------------------------------------------------------------------
  async function benchCircuit(name, paths, vkey, makeInput) {
    const proveTimes = [];
    const verifyTimes = [];
    let lastResult = null;

    for (let i = 0; i < PROVE_RUNS; i++) {
      const input = makeInput();
      const t0 = performance.now();
      const { proof, publicSignals } = await snarkjs.groth16.fullProve(
        input,
        paths.wasm,
        paths.zkey
      );
      const proveMs = performance.now() - t0;

      const t1 = performance.now();
      const valid = await snarkjs.groth16.verify(vkey, publicSignals, proof);
      const verifyMs = performance.now() - t1;

      if (!valid) {
        throw new Error(`Local groth16.verify failed for circuit "${name}" on run #${i + 1}`);
      }

      proveTimes.push(proveMs);
      verifyTimes.push(verifyMs);
      lastResult = { input, proof, publicSignals };
    }

    return {
      proveAvgMs: avg(proveTimes),
      proveMinMs: Math.min(...proveTimes),
      proveMaxMs: Math.max(...proveTimes),
      verifyAvgMs: avg(verifyTimes),
      verifyMinMs: Math.min(...verifyTimes),
      verifyMaxMs: Math.max(...verifyTimes),
      lastResult,
    };
  }

  const mintBench = await benchCircuit("mint", mintPaths, mintVkey, () => {
    const s = randomFieldElement();
    const a = randomFieldElement();
    const b = addressToField(alice.address);
    const C = hash3(s, a, b);
    return {
      s: s.toString(),
      a: a.toString(),
      b: b.toString(),
      C: C.toString(),
    };
  });

  const spendBench = await benchCircuit("spend", spendPaths, spendVkey, () => {
    const s = randomFieldElement();
    const a = randomFieldElement();
    const b = addressToField(alice.address);
    const C = hash3(s, a, b);
    const nullifier = hash2(s, C);
    const tree = buildMerkleTree([C], hash2);
    const mp = tree.getProof(0);
    const nonce = randomNonce();
    const x = computeChallengeX(bob.address, nonce);
    const y = computeY(a, x, b);
    return {
      s: s.toString(),
      a: a.toString(),
      b: b.toString(),
      pathElements: mp.pathElements.map((e) => e.toString()),
      pathIndices: mp.pathIndices.map((i) => i.toString()),
      root: mp.root.toString(),
      nullifier: nullifier.toString(),
      x: x.toString(),
      y: y.toString(),
    };
  });

  const hopBench = await benchCircuit("hop", hopPaths, hopVkey, () => {
    const idSecret = randomFieldElement();
    const idSalt = randomFieldElement();
    const b1 = addressToField(bob.address);
    const idCommit = hash3(idSecret, idSalt, b1);
    const idTree = buildMerkleTree([idCommit], hash2);
    const idMp = idTree.getProof(0);

    const hopSalt = randomFieldElement();
    const a1 = randomFieldElement();
    const hopCommit = hash3(hopSalt, a1, b1);
    const nonce1 = randomNonce();
    const x1 = computeChallengeX(charlie.address, nonce1);
    const y1 = computeY(a1, x1, b1);

    return {
      idSecret: idSecret.toString(),
      idSalt: idSalt.toString(),
      b1: b1.toString(),
      idPathElements: idMp.pathElements.map((e) => e.toString()),
      idPathIndices: idMp.pathIndices.map((i) => i.toString()),
      hopSalt: hopSalt.toString(),
      a1: a1.toString(),
      idRoot: idMp.root.toString(),
      hopCommit: hopCommit.toString(),
      x1: x1.toString(),
      y1: y1.toString(),
    };
  });

  // -------------------------------------------------------------------------
  // 3. Offline JSON Payload Sizes (Exact Frontend Format)
  // -------------------------------------------------------------------------
  const directNonce = randomNonce();
  const directCheckPayload = {
    root: spendBench.lastResult.input.root,
    nullifier: spendBench.lastResult.input.nullifier,
    recipient: ethers.getAddress(bob.address),
    nonce: directNonce.toString(),
    y: spendBench.lastResult.input.y,
    proof: spendBench.lastResult.proof,
  };
  const directJson = JSON.stringify(directCheckPayload);
  const directBytes = Buffer.byteLength(directJson, "utf8");

  const hop0Nonce = randomNonce();
  const hop0Payload = {
    type: "hop0",
    root: spendBench.lastResult.input.root,
    nullifier: spendBench.lastResult.input.nullifier,
    hopCommit: hopBench.lastResult.input.hopCommit,
    nonce0: hop0Nonce.toString(),
    y0: spendBench.lastResult.input.y,
    proof: spendBench.lastResult.proof,
  };
  const hop0Json = JSON.stringify(hop0Payload);
  const hop0Bytes = Buffer.byteLength(hop0Json, "utf8");

  const hop1Nonce = randomNonce();
  const chainPayload = {
    type: "chain",
    hop0: {
      root: hop0Payload.root,
      nullifier: hop0Payload.nullifier,
      hopCommit: hop0Payload.hopCommit,
      nonce0: hop0Payload.nonce0,
      y0: hop0Payload.y0,
      proof: hop0Payload.proof,
    },
    hop1: {
      idRoot: hopBench.lastResult.input.idRoot,
      recipient: ethers.getAddress(charlie.address),
      nonce1: hop1Nonce.toString(),
      y1: hopBench.lastResult.input.y1,
      proof: hopBench.lastResult.proof,
    },
  };
  const chainJson = JSON.stringify(chainPayload);
  const chainBytes = Buffer.byteLength(chainJson, "utf8");

  // -------------------------------------------------------------------------
  // 4. Real Solidity Gas Measurements (Local Hardhat EVM)
  // -------------------------------------------------------------------------
  async function proveMint(s, a, b, C) {
    const { proof, publicSignals } = await snarkjs.groth16.fullProve(
      { s: s.toString(), a: a.toString(), b: b.toString(), C: C.toString() },
      mintPaths.wasm,
      mintPaths.zkey
    );
    return exportSolidityProof(proof, publicSignals);
  }

  async function proveSpend({ s, a, b, root, nullifier, x, y, pathElements, pathIndices }) {
    const { proof, publicSignals } = await snarkjs.groth16.fullProve(
      {
        s: s.toString(),
        a: a.toString(),
        b: b.toString(),
        pathElements: pathElements.map((e) => e.toString()),
        pathIndices: pathIndices.map((i) => i.toString()),
        root: root.toString(),
        nullifier: nullifier.toString(),
        x: x.toString(),
        y: y.toString(),
      },
      spendPaths.wasm,
      spendPaths.zkey
    );
    return exportSolidityProof(proof, publicSignals);
  }

  async function proveHop({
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
    const { proof, publicSignals } = await snarkjs.groth16.fullProve(
      {
        idSecret: idSecret.toString(),
        idSalt: idSalt.toString(),
        b1: b1.toString(),
        idPathElements: idPathElements.map((e) => e.toString()),
        idPathIndices: idPathIndices.map((i) => i.toString()),
        hopSalt: hopSalt.toString(),
        a1: a1.toString(),
        idRoot: idRoot.toString(),
        hopCommit: hopCommit.toString(),
        x1: x1.toString(),
        y1: y1.toString(),
      },
      hopPaths.wasm,
      hopPaths.zkey
    );
    return exportSolidityProof(proof, publicSignals);
  }

  async function createNote(offlineCash, signer) {
    const s = randomFieldElement();
    const a = randomFieldElement();
    const b = addressToField(signer.address);
    const C = hash3(s, a, b);
    const nullifier = hash2(s, C);
    const proof = await proveMint(s, a, b, C);
    const tx = await offlineCash
      .connect(signer)
      .mintNote(C, proof.pA, proof.pB, proof.pC, { value: NOTE_VALUE });
    const receipt = await tx.wait();
    return { s, a, b, C, nullifier, receipt };
  }

  async function createIdentity(offlineCash, signer) {
    const idSecret = randomFieldElement();
    const idSalt = randomFieldElement();
    const b1 = addressToField(signer.address);
    const idCommit = hash3(idSecret, idSalt, b1);
    const proof = await proveMint(idSecret, idSalt, b1, idCommit);
    const tx = await offlineCash
      .connect(signer)
      .registerIdentity(idCommit, proof.pA, proof.pB, proof.pC);
    const receipt = await tx.wait();
    return { idSecret, idSalt, b1, idCommit, receipt };
  }

  // Scenario A: Direct 1-hop honest redemption + Depth-0 slashing + Depth 1->2 WoT cascade slashing
  const { offlineCash: ocA, deployGas } = await deploySystem(alice);

  const depositTx = await ocA.connect(alice).depositBond({ value: NOTE_VALUE });
  const depositGas = (await depositTx.wait()).gasUsed;

  await (await ocA.connect(eve).depositBond({ value: HALF_NOTE })).wait();
  await (await ocA.connect(frank).depositBond({ value: NOTE_VALUE })).wait();

  const vouchTx = await ocA.connect(eve).vouch(alice.address, NOTE_VALUE);
  const vouchGas = (await vouchTx.wait()).gasUsed;
  await (await ocA.connect(frank).vouch(eve.address, NOTE_VALUE)).wait();

  const noteA = await createNote(ocA, alice);
  const mintNoteGas = noteA.receipt.gasUsed;

  const treeA = buildMerkleTree([noteA.C], hash2);
  const mpA = treeA.getProof(0);

  // Honest redeemNote (Bob)
  const nonceBob = randomNonce();
  const xBob = computeChallengeX(bob.address, nonceBob);
  const yBob = computeY(noteA.a, xBob, noteA.b);
  const pBob = await proveSpend({
    s: noteA.s,
    a: noteA.a,
    b: noteA.b,
    root: mpA.root,
    nullifier: noteA.nullifier,
    x: xBob,
    y: yBob,
    pathElements: mpA.pathElements,
    pathIndices: mpA.pathIndices,
  });
  const redeemHonestReceipt = await (
    await ocA
      .connect(bob)
      .redeemNote(mpA.root, noteA.nullifier, bob.address, nonceBob, yBob, pBob.pA, pBob.pB, pBob.pC)
  ).wait();
  const redeemHonestGas = redeemHonestReceipt.gasUsed;

  // Double-spend redeemNote (Charlie -> Depth 0 slash on Alice)
  const nonceCharlie = randomNonce();
  const xCharlie = computeChallengeX(charlie.address, nonceCharlie);
  const yCharlie = computeY(noteA.a, xCharlie, noteA.b);
  const pCharlie = await proveSpend({
    s: noteA.s,
    a: noteA.a,
    b: noteA.b,
    root: mpA.root,
    nullifier: noteA.nullifier,
    x: xCharlie,
    y: yCharlie,
    pathElements: mpA.pathElements,
    pathIndices: mpA.pathIndices,
  });
  const redeemSlashD0Receipt = await (
    await ocA
      .connect(charlie)
      .redeemNote(
        mpA.root,
        noteA.nullifier,
        charlie.address,
        nonceCharlie,
        yCharlie,
        pCharlie.pA,
        pCharlie.pB,
        pCharlie.pC
      )
  ).wait();
  const redeemSlashD0Gas = redeemSlashD0Receipt.gasUsed;
  if ((await ocA.cheaterOf(noteA.nullifier)) !== alice.address) {
    throw new Error("Expected Alice to be recovered on double-spend");
  }

  // Triple-spend redeemNote (Dave -> Depth 1 Eve + Depth 2 Frank cascade slash)
  const nonceDave = randomNonce();
  const xDave = computeChallengeX(dave.address, nonceDave);
  const yDave = computeY(noteA.a, xDave, noteA.b);
  const pDave = await proveSpend({
    s: noteA.s,
    a: noteA.a,
    b: noteA.b,
    root: mpA.root,
    nullifier: noteA.nullifier,
    x: xDave,
    y: yDave,
    pathElements: mpA.pathElements,
    pathIndices: mpA.pathIndices,
  });
  const redeemSlashCascadeReceipt = await (
    await ocA
      .connect(dave)
      .redeemNote(
        mpA.root,
        noteA.nullifier,
        dave.address,
        nonceDave,
        yDave,
        pDave.pA,
        pDave.pB,
        pDave.pC
      )
  ).wait();
  const redeemSlashCascadeGas = redeemSlashCascadeReceipt.gasUsed;
  if ((await ocA.bonds(frank.address)) !== HALF_NOTE) {
    throw new Error("Expected Depth-2 cascade slash on Frank");
  }

  // Scenario B: 2-hop chain honest redemption + Hop-1 fork cascade slashing (Bob -> Eve -> Frank)
  const { offlineCash: ocB } = await deploySystem(alice);

  await (await ocB.connect(alice).depositBond({ value: NOTE_VALUE })).wait();
  await (await ocB.connect(bob).depositBond({ value: HALF_NOTE })).wait();
  await (await ocB.connect(eve).depositBond({ value: HALF_NOTE / 2n })).wait();
  await (await ocB.connect(frank).depositBond({ value: NOTE_VALUE })).wait();
  await (await ocB.connect(eve).vouch(bob.address, NOTE_VALUE)).wait();
  await (await ocB.connect(frank).vouch(eve.address, NOTE_VALUE)).wait();

  const noteB = await createNote(ocB, alice);
  const bobIdB = await createIdentity(ocB, bob);
  const registerIdentityGas = bobIdB.receipt.gasUsed;

  const noteTreeB = buildMerkleTree([noteB.C], hash2);
  const idTreeB = buildMerkleTree([bobIdB.idCommit], hash2);
  const noteMpB = noteTreeB.getProof(0);
  const idMpB = idTreeB.getProof(0);

  const hopSaltB = randomFieldElement();
  const a1B = randomFieldElement();
  const hopCommitB = hash3(hopSaltB, a1B, bobIdB.b1);
  const nonce0B = randomNonce();
  const x0B = computeHop0ChallengeX(hopCommitB, nonce0B);
  const y0B = computeY(noteB.a, x0B, noteB.b);
  const hop0ProofB = await proveSpend({
    s: noteB.s,
    a: noteB.a,
    b: noteB.b,
    root: noteMpB.root,
    nullifier: noteB.nullifier,
    x: x0B,
    y: y0B,
    pathElements: noteMpB.pathElements,
    pathIndices: noteMpB.pathIndices,
  });

  const h0B = {
    root: noteMpB.root,
    nullifier: noteB.nullifier,
    hopCommit: hopCommitB,
    nonce0: nonce0B,
    y0: y0B,
    proof: { pA: hop0ProofB.pA, pB: hop0ProofB.pB, pC: hop0ProofB.pC },
  };

  async function buildHop1(recipientAddr) {
    const n1 = randomNonce();
    const x1 = computeChallengeX(recipientAddr, n1);
    const y1 = computeY(a1B, x1, bobIdB.b1);
    const p1 = await proveHop({
      idSecret: bobIdB.idSecret,
      idSalt: bobIdB.idSalt,
      b1: bobIdB.b1,
      idPathElements: idMpB.pathElements,
      idPathIndices: idMpB.pathIndices,
      hopSalt: hopSaltB,
      a1: a1B,
      idRoot: idMpB.root,
      hopCommit: hopCommitB,
      x1,
      y1,
    });
    return {
      idRoot: idMpB.root,
      recipient: recipientAddr,
      nonce1: n1,
      y1,
      proof: { pA: p1.pA, pB: p1.pB, pC: p1.pC },
    };
  }

  // Honest 2-hop chain redemption (Charlie)
  const h1Charlie = await buildHop1(charlie.address);
  const redeemChainHonestReceipt = await (
    await ocB.connect(charlie).redeemChain(h0B, h1Charlie)
  ).wait();
  const redeemChainHonestGas = redeemChainHonestReceipt.gasUsed;

  // Hop-1 fork with full Depth 0 (Bob) -> Depth 1 (Eve) -> Depth 2 (Frank) cascade slashing
  const h1Dave = await buildHop1(dave.address);
  const redeemChainHop1CascadeReceipt = await (
    await ocB.connect(dave).redeemChain(h0B, h1Dave)
  ).wait();
  const redeemChainHop1CascadeGas = redeemChainHop1CascadeReceipt.gasUsed;
  if ((await ocB.bonds(bob.address)) !== 0n || (await ocB.bonds(eve.address)) !== 0n) {
    throw new Error("Expected Bob and Eve bonds to be slashed in Hop-1 cascade");
  }
  if ((await ocB.bonds(alice.address)) !== NOTE_VALUE) {
    throw new Error("Expected Alice bond to remain untouched on Hop-1 fork");
  }

  // Scenario C: Hop-1 fork with Depth 0 (Bob) -> Depth 1 (Eve) cascade (matching test #11)
  const { offlineCash: ocC } = await deploySystem(alice);
  await (await ocC.connect(alice).depositBond({ value: NOTE_VALUE })).wait();
  await (await ocC.connect(bob).depositBond({ value: HALF_NOTE })).wait();
  await (await ocC.connect(eve).depositBond({ value: NOTE_VALUE })).wait();
  await (await ocC.connect(eve).vouch(bob.address, NOTE_VALUE)).wait();

  const noteC = await createNote(ocC, alice);
  const bobIdC = await createIdentity(ocC, bob);
  const noteMpC = buildMerkleTree([noteC.C], hash2).getProof(0);
  const idMpC = buildMerkleTree([bobIdC.idCommit], hash2).getProof(0);

  const hopSaltC = randomFieldElement();
  const a1C = randomFieldElement();
  const hopCommitC = hash3(hopSaltC, a1C, bobIdC.b1);
  const nonce0C = randomNonce();
  const x0C = computeHop0ChallengeX(hopCommitC, nonce0C);
  const y0C = computeY(noteC.a, x0C, noteC.b);
  const hop0ProofC = await proveSpend({
    s: noteC.s,
    a: noteC.a,
    b: noteC.b,
    root: noteMpC.root,
    nullifier: noteC.nullifier,
    x: x0C,
    y: y0C,
    pathElements: noteMpC.pathElements,
    pathIndices: noteMpC.pathIndices,
  });
  const h0C = {
    root: noteMpC.root,
    nullifier: noteC.nullifier,
    hopCommit: hopCommitC,
    nonce0: nonce0C,
    y0: y0C,
    proof: { pA: hop0ProofC.pA, pB: hop0ProofC.pB, pC: hop0ProofC.pC },
  };
  const makeHop1C = async (recipientAddr) => {
    const n1 = randomNonce();
    const x1 = computeChallengeX(recipientAddr, n1);
    const y1 = computeY(a1C, x1, bobIdC.b1);
    const p1 = await proveHop({
      idSecret: bobIdC.idSecret,
      idSalt: bobIdC.idSalt,
      b1: bobIdC.b1,
      idPathElements: idMpC.pathElements,
      idPathIndices: idMpC.pathIndices,
      hopSalt: hopSaltC,
      a1: a1C,
      idRoot: idMpC.root,
      hopCommit: hopCommitC,
      x1,
      y1,
    });
    return {
      idRoot: idMpC.root,
      recipient: recipientAddr,
      nonce1: n1,
      y1,
      proof: { pA: p1.pA, pB: p1.pB, pC: p1.pC },
    };
  };
  await (await ocC.connect(charlie).redeemChain(h0C, await makeHop1C(charlie.address))).wait();
  const redeemChainHop1D1Receipt = await (
    await ocC.connect(dave).redeemChain(h0C, await makeHop1C(dave.address))
  ).wait();
  const redeemChainHop1D1Gas = redeemChainHop1D1Receipt.gasUsed;

  // Scenario D: Hop-0 fork slashing (Alice double-spends direct + Hop-0; Bob is honest)
  const { offlineCash: ocD } = await deploySystem(alice);
  await (await ocD.connect(alice).depositBond({ value: NOTE_VALUE })).wait();
  await (await ocD.connect(bob).depositBond({ value: NOTE_VALUE })).wait();

  const noteD = await createNote(ocD, alice);
  const bobIdD = await createIdentity(ocD, bob);
  const noteMpD = buildMerkleTree([noteD.C], hash2).getProof(0);
  const idMpD = buildMerkleTree([bobIdD.idCommit], hash2).getProof(0);

  // Direct spend to Dave first
  const nDaveD = randomNonce();
  const xDaveD = computeChallengeX(dave.address, nDaveD);
  const yDaveD = computeY(noteD.a, xDaveD, noteD.b);
  const pDaveD = await proveSpend({
    s: noteD.s,
    a: noteD.a,
    b: noteD.b,
    root: noteMpD.root,
    nullifier: noteD.nullifier,
    x: xDaveD,
    y: yDaveD,
    pathElements: noteMpD.pathElements,
    pathIndices: noteMpD.pathIndices,
  });
  await (
    await ocD
      .connect(dave)
      .redeemNote(
        noteMpD.root,
        noteD.nullifier,
        dave.address,
        nDaveD,
        yDaveD,
        pDaveD.pA,
        pDaveD.pB,
        pDaveD.pC
      )
  ).wait();

  // Then Charlie redeems 2-hop chain -> detects Hop-0 fork (Alice), Bob untouched
  const hopSaltD = randomFieldElement();
  const a1D = randomFieldElement();
  const hopCommitD = hash3(hopSaltD, a1D, bobIdD.b1);
  const nonce0D = randomNonce();
  const x0D = computeHop0ChallengeX(hopCommitD, nonce0D);
  const y0D = computeY(noteD.a, x0D, noteD.b);
  const hop0ProofD = await proveSpend({
    s: noteD.s,
    a: noteD.a,
    b: noteD.b,
    root: noteMpD.root,
    nullifier: noteD.nullifier,
    x: x0D,
    y: y0D,
    pathElements: noteMpD.pathElements,
    pathIndices: noteMpD.pathIndices,
  });
  const nonce1D = randomNonce();
  const x1D = computeChallengeX(charlie.address, nonce1D);
  const y1D = computeY(a1D, x1D, bobIdD.b1);
  const hop1ProofD = await proveHop({
    idSecret: bobIdD.idSecret,
    idSalt: bobIdD.idSalt,
    b1: bobIdD.b1,
    idPathElements: idMpD.pathElements,
    idPathIndices: idMpD.pathIndices,
    hopSalt: hopSaltD,
    a1: a1D,
    idRoot: idMpD.root,
    hopCommit: hopCommitD,
    x1: x1D,
    y1: y1D,
  });
  const redeemChainHop0ForkReceipt = await (
    await ocD.connect(charlie).redeemChain(
      {
        root: noteMpD.root,
        nullifier: noteD.nullifier,
        hopCommit: hopCommitD,
        nonce0: nonce0D,
        y0: y0D,
        proof: { pA: hop0ProofD.pA, pB: hop0ProofD.pB, pC: hop0ProofD.pC },
      },
      {
        idRoot: idMpD.root,
        recipient: charlie.address,
        nonce1: nonce1D,
        y1: y1D,
        proof: { pA: hop1ProofD.pA, pB: hop1ProofD.pB, pC: hop1ProofD.pC },
      }
    )
  ).wait();
  const redeemChainHop0ForkGas = redeemChainHop0ForkReceipt.gasUsed;

  // -------------------------------------------------------------------------
  // Print Formatted Summary Tables
  // -------------------------------------------------------------------------
  console.log("1) ZK Circuits (Circom 2.x / Groth16 BN254)");
  console.log("--------------------------------------------------------------------------");
  const circuitTable = [
    {
      Circuit: "mint.circom",
      NonLinear: circuitStats.mint.nonLinear ?? "N/A (no .r1cs)",
      Linear: circuitStats.mint.linear ?? "N/A",
      TotalR1CS: circuitStats.mint.totalR1CS ?? "N/A",
      QAPDomain: circuitStats.mint.domainSize,
      PubIn: circuitStats.mint.nPubInputs,
      PrvIn: circuitStats.mint.nPrvInputs ?? "N/A",
      ProveAvg: fmtMs(mintBench.proveAvgMs),
      VerifyAvg: fmtMs(mintBench.verifyAvgMs),
      WasmZkey: `${fmtKB(circuitStats.mint.wasmBytes)} / ${fmtKB(circuitStats.mint.zkeyBytes)}`,
    },
    {
      Circuit: "spend.circom",
      NonLinear: circuitStats.spend.nonLinear ?? "N/A (no .r1cs)",
      Linear: circuitStats.spend.linear ?? "N/A",
      TotalR1CS: circuitStats.spend.totalR1CS ?? "N/A",
      QAPDomain: circuitStats.spend.domainSize,
      PubIn: circuitStats.spend.nPubInputs,
      PrvIn: circuitStats.spend.nPrvInputs ?? "N/A",
      ProveAvg: fmtMs(spendBench.proveAvgMs),
      VerifyAvg: fmtMs(spendBench.verifyAvgMs),
      WasmZkey: `${fmtKB(circuitStats.spend.wasmBytes)} / ${fmtKB(circuitStats.spend.zkeyBytes)}`,
    },
    {
      Circuit: "hop.circom",
      NonLinear: circuitStats.hop.nonLinear ?? "N/A (no .r1cs)",
      Linear: circuitStats.hop.linear ?? "N/A",
      TotalR1CS: circuitStats.hop.totalR1CS ?? "N/A",
      QAPDomain: circuitStats.hop.domainSize,
      PubIn: circuitStats.hop.nPubInputs,
      PrvIn: circuitStats.hop.nPrvInputs ?? "N/A",
      ProveAvg: fmtMs(hopBench.proveAvgMs),
      VerifyAvg: fmtMs(hopBench.verifyAvgMs),
      WasmZkey: `${fmtKB(circuitStats.hop.wasmBytes)} / ${fmtKB(circuitStats.hop.zkeyBytes)}`,
    },
  ];
  console.table(circuitTable);

  console.log("\n2) Offline QR / JSON Payload Sizes (UTF-8, exact PWA schema)");
  console.log("--------------------------------------------------------------------------");
  const payloadTable = [
    {
      Payload: "Direct 1-Hop Check (Alice -> Bob)",
      Bytes: directBytes,
      AnimatedQRFrames_450B: Math.ceil(directBytes / QR_CHUNK_SIZE),
      FitsSingleQR_2900B: directBytes <= 2900 ? "Yes" : "No",
    },
    {
      Payload: "Hop-0 Forwarding Check (Alice -> Bob)",
      Bytes: hop0Bytes,
      AnimatedQRFrames_450B: Math.ceil(hop0Bytes / QR_CHUNK_SIZE),
      FitsSingleQR_2900B: hop0Bytes <= 2900 ? "Yes" : "No",
    },
    {
      Payload: "2-Hop Chain Check (Bob -> Charlie)",
      Bytes: chainBytes,
      AnimatedQRFrames_450B: Math.ceil(chainBytes / QR_CHUNK_SIZE),
      FitsSingleQR_2900B: chainBytes <= 2900 ? "Yes" : "No",
    },
  ];
  console.table(payloadTable);

  console.log("\n3) On-Chain Solidity Gas Costs (Hardhat Local EVM, Solidity 0.8.24)");
  console.log("--------------------------------------------------------------------------");
  const gasTable = [
    { Operation: "depositBond()", GasUsed: fmtNum(depositGas) },
    { Operation: "vouch()", GasUsed: fmtNum(vouchGas) },
    { Operation: "mintNote() [Poseidon Depth-8 insert + Groth16]", GasUsed: fmtNum(mintNoteGas) },
    { Operation: "registerIdentity() [Poseidon Depth-8 insert + Groth16]", GasUsed: fmtNum(registerIdentityGas) },
    { Operation: "redeemNote() — honest (1-hop)", GasUsed: fmtNum(redeemHonestGas) },
    { Operation: "redeemNote() — double-spend (Depth-0 slash)", GasUsed: fmtNum(redeemSlashD0Gas) },
    { Operation: "redeemNote() — triple-spend (Depth 1->2 WoT cascade)", GasUsed: fmtNum(redeemSlashCascadeGas) },
    { Operation: "redeemChain() — honest (2-hop)", GasUsed: fmtNum(redeemChainHonestGas) },
    { Operation: "redeemChain() — Hop-0 fork slash (Alice, Depth 0)", GasUsed: fmtNum(redeemChainHop0ForkGas) },
    { Operation: "redeemChain() — Hop-1 fork cascade (Bob -> Eve, Depth 0->1)", GasUsed: fmtNum(redeemChainHop1D1Gas) },
    { Operation: "redeemChain() — Hop-1 fork cascade (Bob -> Eve -> Frank, Depth 0->1->2)", GasUsed: fmtNum(redeemChainHop1CascadeGas) },
  ];
  console.table(gasTable);

  console.log("\n4) Contract Deployment Gas");
  console.log("--------------------------------------------------------------------------");
  const deployTable = Object.entries(deployGas).map(([Contract, gas]) => ({
    Contract,
    DeployGas: fmtNum(gas),
  }));
  console.table(deployTable);

  if (globalThis.curve_bn128) {
    await globalThis.curve_bn128.terminate();
  }
}

main().catch(async (err) => {
  console.error(err);
  if (globalThis.curve_bn128) {
    await globalThis.curve_bn128.terminate();
  }
  process.exitCode = 1;
});
