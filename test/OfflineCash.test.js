const path = require("path");
const crypto = require("crypto");
const { expect } = require("chai");
const { ethers } = require("hardhat");
const snarkjs = require("snarkjs");
const { buildPoseidon, poseidonContract } = require("circomlibjs");

const R = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const NOTE_VALUE = ethers.parseEther("0.01");
const HALF_NOTE = ethers.parseEther("0.005");
const DEPTH = 8;
const DAY = 86400;

const MINT_WASM = path.join(__dirname, "../build/mint/mint_js/mint.wasm");
const MINT_ZKEY = path.join(__dirname, "../build/mint/mint_final.zkey");
const SPEND_WASM = path.join(__dirname, "../build/spend/spend_js/spend.wasm");
const SPEND_ZKEY = path.join(__dirname, "../build/spend/spend_final.zkey");
const HOP_WASM = path.join(__dirname, "../build/hop/hop_js/hop.wasm");
const HOP_ZKEY = path.join(__dirname, "../build/hop/hop_final.zkey");

async function advanceTime(seconds) {
  await ethers.provider.send("evm_increaseTime", [seconds]);
  await ethers.provider.send("evm_mine", []);
}

function randomFieldElement() {
  let val = 0n;
  while (val === 0n) {
    val = BigInt("0x" + crypto.randomBytes(31).toString("hex")) % R;
  }
  return val;
}

function addressToField(addr) {
  return BigInt(addr);
}

function computeChallengeX(recipient, nonce) {
  const hashHex = ethers.solidityPackedKeccak256(
    ["address", "uint256"],
    [recipient, nonce]
  );
  return BigInt(hashHex) % R;
}

function computeHop0ChallengeX(hopCommit, nonce0) {
  const hashHex = ethers.solidityPackedKeccak256(
    ["string", "uint256", "uint256"],
    ["HOP0", hopCommit, nonce0]
  );
  return BigInt(hashHex) % R;
}

function computeY(a, x, b) {
  return (a * x + b) % R;
}

function buildMerkleTree(leaves, hash2, depth = DEPTH) {
  const zeros = [0n];
  for (let i = 1; i <= depth; i++) {
    zeros.push(hash2(zeros[i - 1], zeros[i - 1]));
  }

  const layers = [];
  const level0 = leaves.map((v) => BigInt(v));
  layers.push(level0);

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

async function generateMintProof({ s, a, b, C }) {
  const { proof, publicSignals } = await snarkjs.groth16.fullProve(
    {
      s: s.toString(),
      a: a.toString(),
      b: b.toString(),
      C: C.toString(),
    },
    MINT_WASM,
    MINT_ZKEY
  );

  const calldata = await snarkjs.groth16.exportSolidityCallData(proof, publicSignals);
  const [pA, pB, pC, pubSignals] = JSON.parse("[" + calldata + "]");
  return { pA, pB, pC, pubSignals };
}

async function generateSpendProof({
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
    SPEND_WASM,
    SPEND_ZKEY
  );

  const calldata = await snarkjs.groth16.exportSolidityCallData(proof, publicSignals);
  const [pA, pB, pC, pubSignals] = JSON.parse("[" + calldata + "]");
  return { pA, pB, pC, pubSignals };
}

async function generateHopProof({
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
    HOP_WASM,
    HOP_ZKEY
  );

  const calldata = await snarkjs.groth16.exportSolidityCallData(proof, publicSignals);
  const [pA, pB, pC, pubSignals] = JSON.parse("[" + calldata + "]");
  return { pA, pB, pC, pubSignals };
}

describe("OfflineCash v0.5 (Epochs, Timelocks, 2-Hop Chaining & Web of Trust)", function () {
  let poseidon;
  let poseidonLite;
  let alice;
  let bob;
  let charlie;
  let dave;
  let eve;
  let frank;
  let poseidon2Contract;
  let offlineCash;

  function hash2(left, right) {
    return poseidon.F.toObject(poseidon([left, right]));
  }

  function hash3(s, a, b) {
    return poseidon.F.toObject(poseidon([s, a, b]));
  }

  async function prepareMint(signer) {
    const s = randomFieldElement();
    const a = randomFieldElement();
    const b = addressToField(signer.address);
    const C = hash3(s, a, b);
    const nullifier = hash2(s, C);
    const mintProof = await generateMintProof({ s, a, b, C });
    return { s, a, b, C, nullifier, mintProof };
  }

  async function mintNoteFor(signer) {
    const prep = await prepareMint(signer);
    const tx = await offlineCash
      .connect(signer)
      .mintNote(prep.C, prep.mintProof.pA, prep.mintProof.pB, prep.mintProof.pC, {
        value: NOTE_VALUE,
      });
    const receipt = await tx.wait();

    let leafIndex;
    let newRoot;
    let epoch;
    for (const log of receipt.logs) {
      try {
        const parsed = offlineCash.interface.parseLog(log);
        if (parsed && parsed.name === "NoteMinted") {
          leafIndex = Number(parsed.args.leafIndex);
          newRoot = parsed.args.newRoot;
          epoch = Number(parsed.args.epoch);
          break;
        }
      } catch {
        // ignore
      }
    }

    return { ...prep, leafIndex, newRoot, epoch };
  }

  async function registerIdentityFor(signer) {
    const idSecret = randomFieldElement();
    const idSalt = randomFieldElement();
    const b1 = addressToField(signer.address);
    const idCommit = hash3(idSecret, idSalt, b1);

    const idProof = await generateMintProof({
      s: idSecret,
      a: idSalt,
      b: b1,
      C: idCommit,
    });

    const tx = await offlineCash
      .connect(signer)
      .registerIdentity(idCommit, idProof.pA, idProof.pB, idProof.pC);
    const receipt = await tx.wait();

    let leafIndex;
    let newIdRoot;
    let epoch;
    for (const log of receipt.logs) {
      try {
        const parsed = offlineCash.interface.parseLog(log);
        if (parsed && parsed.name === "IdentityRegistered") {
          leafIndex = Number(parsed.args.leafIndex);
          newIdRoot = parsed.args.newIdRoot;
          epoch = Number(parsed.args.epoch);
          break;
        }
      } catch {
        // ignore
      }
    }

    return { idSecret, idSalt, b1, idCommit, leafIndex, newIdRoot, epoch };
  }

  before(async function () {
    poseidon = await buildPoseidon();
    poseidonLite = await import("../frontend/node_modules/poseidon-lite/index.js");
  });

  after(async function () {
    if (globalThis.curve_bn128) {
      await globalThis.curve_bn128.terminate();
    }
  });

  beforeEach(async function () {
    [alice, bob, charlie, dave, eve, frank] = await ethers.getSigners();

    const Poseidon2Factory = new ethers.ContractFactory(
      poseidonContract.generateABI(2),
      poseidonContract.createCode(2),
      alice
    );
    poseidon2Contract = await Poseidon2Factory.deploy();
    await poseidon2Contract.waitForDeployment();

    const MintVerifier = await ethers.getContractFactory("MintVerifier");
    const mintVerifier = await MintVerifier.deploy();
    await mintVerifier.waitForDeployment();

    const SpendVerifier = await ethers.getContractFactory("SpendVerifier");
    const spendVerifier = await SpendVerifier.deploy();
    await spendVerifier.waitForDeployment();

    const HopVerifier = await ethers.getContractFactory("HopVerifier");
    const hopVerifier = await HopVerifier.deploy();
    await hopVerifier.waitForDeployment();

    const OfflineCash = await ethers.getContractFactory("OfflineCash");
    offlineCash = await OfflineCash.deploy(
      await mintVerifier.getAddress(),
      await spendVerifier.getAddress(),
      await hopVerifier.getAddress(),
      await poseidon2Contract.getAddress(),
      NOTE_VALUE
    );
    await offlineCash.waitForDeployment();
  });

  it("1. PoseidonT3 in Solidity matches circomlibjs and poseidon-lite bit-for-bit (and initial Merkle zeros/root match)", async function () {
    const testPairs = [
      [0n, 0n],
      [1n, 2n],
      [randomFieldElement(), randomFieldElement()],
      [addressToField(alice.address), randomFieldElement()],
    ];

    for (const [left, right] of testPairs) {
      const onChain = await poseidon2Contract["poseidon(uint256[2])"]([left, right]);
      const fromCircomlib = hash2(left, right);
      const fromPoseidonLite = poseidonLite.poseidon2([left, right]);

      expect(onChain).to.equal(fromCircomlib);
      expect(onChain).to.equal(fromPoseidonLite);
    }

    const emptyTree = buildMerkleTree([], hash2);
    for (let i = 0; i < DEPTH; i++) {
      expect(await offlineCash.zeros(i)).to.equal(emptyTree.zeros[i]);
    }
    expect(await offlineCash.getCurrentRoot()).to.equal(emptyTree.root);
    expect(await offlineCash.getCurrentIdRoot()).to.equal(emptyTree.root);
    expect(await offlineCash.currentEpoch()).to.equal(0n);
  });

  it("2. Anonymous honest cycle: 3 notes minted into Merkle tree -> Bob redeems note #1 by (root, nullifier) without leaking C or Alice", async function () {
    await offlineCash.connect(alice).depositBond({ value: NOTE_VALUE });
    await offlineCash.connect(dave).depositBond({ value: NOTE_VALUE * 2n });

    const note0 = await mintNoteFor(dave);
    const note1 = await mintNoteFor(alice);
    const note2 = await mintNoteFor(dave);

    expect(note0.leafIndex).to.equal(0);
    expect(note1.leafIndex).to.equal(1);
    expect(note2.leafIndex).to.equal(2);
    expect(await offlineCash.getEpochNoteCount(0)).to.equal(3n);

    const tree = buildMerkleTree([note0.C, note1.C, note2.C], hash2);
    expect(await offlineCash.getCurrentRoot()).to.equal(tree.root);

    const merkleProof = tree.getProof(note1.leafIndex);
    const nonceBob = 1001n;
    const xBob = computeChallengeX(bob.address, nonceBob);
    const yBob = computeY(note1.a, xBob, note1.b);

    const spendProof = await generateSpendProof({
      s: note1.s,
      a: note1.a,
      b: note1.b,
      root: merkleProof.root,
      nullifier: note1.nullifier,
      x: xBob,
      y: yBob,
      pathElements: merkleProof.pathElements,
      pathIndices: merkleProof.pathIndices,
    });

    const redeemTx = await offlineCash
      .connect(bob)
      .redeemNote(
        merkleProof.root,
        note1.nullifier,
        bob.address,
        nonceBob,
        yBob,
        spendProof.pA,
        spendProof.pB,
        spendProof.pC
      );

    await expect(redeemTx).to.changeEtherBalance(bob, NOTE_VALUE);
    await expect(redeemTx)
      .to.emit(offlineCash, "Redeemed")
      .withArgs(note1.nullifier, bob.address);

    const receipt = await redeemTx.wait();
    const cHex = ethers.zeroPadValue(ethers.toBeHex(note1.C), 32).slice(2).toLowerCase();
    const aliceHex = alice.address.slice(2).toLowerCase();
    const txDataLower = redeemTx.data.toLowerCase();
    const logsBlob = JSON.stringify(receipt.logs).toLowerCase();

    expect(txDataLower).to.not.include(cHex);
    expect(txDataLower).to.not.include(aliceHex);
    expect(logsBlob).to.not.include(cHex);
    expect(logsBlob).to.not.include(aliceHex);

    expect(await offlineCash.cheaterOf(note1.nullifier)).to.equal(ethers.ZeroAddress);
    expect(await offlineCash.bonds(alice.address)).to.equal(NOTE_VALUE);
  });

  it("3. Rejects redemption with an unknown/forged Merkle root", async function () {
    const s = randomFieldElement();
    const a = randomFieldElement();
    const b = addressToField(alice.address);
    const C = hash3(s, a, b);
    const nullifier = hash2(s, C);

    const fakeTree = buildMerkleTree([C], hash2);
    const fakeProof = fakeTree.getProof(0);
    const nonce = 2002n;
    const x = computeChallengeX(bob.address, nonce);
    const y = computeY(a, x, b);

    const spendProof = await generateSpendProof({
      s,
      a,
      b,
      root: fakeProof.root,
      nullifier,
      x,
      y,
      pathElements: fakeProof.pathElements,
      pathIndices: fakeProof.pathIndices,
    });

    await expect(
      offlineCash
        .connect(bob)
        .redeemNote(
          fakeProof.root,
          nullifier,
          bob.address,
          nonce,
          y,
          spendProof.pA,
          spendProof.pB,
          spendProof.pC
        )
    ).to.be.revertedWith("Unknown Merkle root");
  });

  it("4. Rejects replay attack with the same nullifier and nonce", async function () {
    await offlineCash.connect(alice).depositBond({ value: NOTE_VALUE });

    const note0 = await mintNoteFor(alice);
    const tree = buildMerkleTree([note0.C], hash2);
    const merkleProof = tree.getProof(0);

    const nonceBob = 3003n;
    const xBob = computeChallengeX(bob.address, nonceBob);
    const yBob = computeY(note0.a, xBob, note0.b);

    const spendProof = await generateSpendProof({
      s: note0.s,
      a: note0.a,
      b: note0.b,
      root: merkleProof.root,
      nullifier: note0.nullifier,
      x: xBob,
      y: yBob,
      pathElements: merkleProof.pathElements,
      pathIndices: merkleProof.pathIndices,
    });

    await offlineCash
      .connect(bob)
      .redeemNote(
        merkleProof.root,
        note0.nullifier,
        bob.address,
        nonceBob,
        yBob,
        spendProof.pA,
        spendProof.pB,
        spendProof.pC
      );

    await expect(
      offlineCash
        .connect(bob)
        .redeemNote(
          merkleProof.root,
          note0.nullifier,
          bob.address,
          nonceBob,
          yBob,
          spendProof.pA,
          spendProof.pB,
          spendProof.pC
        )
    ).to.be.revertedWith("Replay detected");

    expect(await offlineCash.cheaterOf(note0.nullifier)).to.equal(ethers.ZeroAddress);
    expect(await offlineCash.bonds(alice.address)).to.equal(NOTE_VALUE);
  });

  it("5. Double-spend from anonymous pool: Charlie redeems same nullifier with different nonce -> recovers Alice, slashes bond, pays Charlie", async function () {
    await offlineCash.connect(alice).depositBond({ value: NOTE_VALUE });
    await offlineCash.connect(dave).depositBond({ value: NOTE_VALUE * 2n });

    const note0 = await mintNoteFor(dave);
    const note1 = await mintNoteFor(alice);
    const note2 = await mintNoteFor(dave);

    const tree = buildMerkleTree([note0.C, note1.C, note2.C], hash2);
    const merkleProof = tree.getProof(note1.leafIndex);

    const nonceBob = 4001n;
    const xBob = computeChallengeX(bob.address, nonceBob);
    const yBob = computeY(note1.a, xBob, note1.b);
    const bobProof = await generateSpendProof({
      s: note1.s,
      a: note1.a,
      b: note1.b,
      root: merkleProof.root,
      nullifier: note1.nullifier,
      x: xBob,
      y: yBob,
      pathElements: merkleProof.pathElements,
      pathIndices: merkleProof.pathIndices,
    });

    await expect(
      offlineCash
        .connect(bob)
        .redeemNote(
          merkleProof.root,
          note1.nullifier,
          bob.address,
          nonceBob,
          yBob,
          bobProof.pA,
          bobProof.pB,
          bobProof.pC
        )
    ).to.changeEtherBalance(bob, NOTE_VALUE);

    const nonceCharlie = 4002n;
    const xCharlie = computeChallengeX(charlie.address, nonceCharlie);
    const yCharlie = computeY(note1.a, xCharlie, note1.b);
    const charlieProof = await generateSpendProof({
      s: note1.s,
      a: note1.a,
      b: note1.b,
      root: merkleProof.root,
      nullifier: note1.nullifier,
      x: xCharlie,
      y: yCharlie,
      pathElements: merkleProof.pathElements,
      pathIndices: merkleProof.pathIndices,
    });

    const slashTx = offlineCash
      .connect(charlie)
      .redeemNote(
        merkleProof.root,
        note1.nullifier,
        charlie.address,
        nonceCharlie,
        yCharlie,
        charlieProof.pA,
        charlieProof.pB,
        charlieProof.pC
      );

    await expect(slashTx).to.changeEtherBalance(charlie, NOTE_VALUE);
    await expect(slashTx)
      .to.emit(offlineCash, "CascadeSlashStep")
      .withArgs(note1.nullifier, alice.address, 0, NOTE_VALUE);
    await expect(slashTx)
      .to.emit(offlineCash, "DoubleSpendSlashed")
      .withArgs(note1.nullifier, alice.address, charlie.address, NOTE_VALUE, 0n);

    expect(await offlineCash.bonds(alice.address)).to.equal(0n);
    expect(await offlineCash.bonds(dave.address)).to.equal(NOTE_VALUE * 2n);
    expect(await offlineCash.cheaterOf(note1.nullifier)).to.equal(alice.address);
  });

  it("6. Coverage-based mint limit: Alice mints 1st note, 2nd fails until Eve (Depth 1) + Frank (Depth 2) vouch coverage up to 0.02 ETH", async function () {
    await offlineCash.connect(alice).depositBond({ value: NOTE_VALUE });
    expect(await offlineCash.getEffectiveCoverage(alice.address)).to.equal(NOTE_VALUE);

    await mintNoteFor(alice);
    expect(await offlineCash.mintedNotesInEpoch(alice.address, 0)).to.equal(1n);

    const secondPrep = await prepareMint(alice);
    await expect(
      offlineCash
        .connect(alice)
        .mintNote(
          secondPrep.C,
          secondPrep.mintProof.pA,
          secondPrep.mintProof.pB,
          secondPrep.mintProof.pC,
          { value: NOTE_VALUE }
        )
    ).to.be.revertedWith("Insufficient coverage");

    await offlineCash.connect(eve).depositBond({ value: HALF_NOTE });
    await expect(offlineCash.connect(eve).vouch(alice.address, NOTE_VALUE))
      .to.emit(offlineCash, "VouchUpdated")
      .withArgs(eve.address, alice.address, NOTE_VALUE);

    await offlineCash.connect(frank).depositBond({ value: NOTE_VALUE });
    await expect(offlineCash.connect(frank).vouch(eve.address, NOTE_VALUE))
      .to.emit(offlineCash, "VouchUpdated")
      .withArgs(frank.address, eve.address, NOTE_VALUE);

    expect(await offlineCash.getEffectiveCoverage(alice.address)).to.equal(
      ethers.parseEther("0.02")
    );
    expect(await offlineCash.getGuarantors(alice.address)).to.deep.equal([eve.address]);
    expect(await offlineCash.getGuarantors(eve.address)).to.deep.equal([frank.address]);

    await offlineCash
      .connect(alice)
      .mintNote(
        secondPrep.C,
        secondPrep.mintProof.pA,
        secondPrep.mintProof.pB,
        secondPrep.mintProof.pC,
        { value: NOTE_VALUE }
      );
    expect(await offlineCash.mintedNotesInEpoch(alice.address, 0)).to.equal(2n);
  });

  it("7. Cycle and diamond protection in getEffectiveCoverage: mutual 1 ETH vouches with 0.005 ETH bonds cap at 0.01 ETH", async function () {
    const oneEth = ethers.parseEther("1.0");

    await offlineCash.connect(eve).depositBond({ value: HALF_NOTE });
    await offlineCash.connect(frank).depositBond({ value: HALF_NOTE });

    await offlineCash.connect(eve).vouch(frank.address, oneEth);
    await offlineCash.connect(frank).vouch(eve.address, oneEth);

    await expect(offlineCash.connect(eve).vouch(eve.address, oneEth)).to.be.revertedWith(
      "Cannot vouch for self"
    );

    expect(await offlineCash.getEffectiveCoverage(eve.address)).to.equal(NOTE_VALUE);
    expect(await offlineCash.getEffectiveCoverage(frank.address)).to.equal(NOTE_VALUE);

    await offlineCash.connect(frank).vouch(bob.address, oneEth);
    await offlineCash.connect(eve).vouch(alice.address, oneEth);
    await offlineCash.connect(bob).vouch(alice.address, oneEth);

    expect(await offlineCash.getEffectiveCoverage(alice.address)).to.equal(NOTE_VALUE);
  });

  it("8. Triple spend of one note triggers Depth 0 -> Depth 1 -> Depth 2 cascading slashing with zero shortfall", async function () {
    await offlineCash.connect(alice).depositBond({ value: NOTE_VALUE });
    await offlineCash.connect(eve).depositBond({ value: HALF_NOTE });
    await offlineCash.connect(frank).depositBond({ value: NOTE_VALUE });

    await offlineCash.connect(eve).vouch(alice.address, NOTE_VALUE);
    await offlineCash.connect(frank).vouch(eve.address, NOTE_VALUE);

    expect(await offlineCash.getEffectiveCoverage(alice.address)).to.equal(
      ethers.parseEther("0.02")
    );

    const note = await mintNoteFor(alice);
    const tree = buildMerkleTree([note.C], hash2);
    const merkleProof = tree.getProof(note.leafIndex);

    const spendFor = async (recipientAddr, nonce) => {
      const x = computeChallengeX(recipientAddr, nonce);
      const y = computeY(note.a, x, note.b);
      const proof = await generateSpendProof({
        s: note.s,
        a: note.a,
        b: note.b,
        root: merkleProof.root,
        nullifier: note.nullifier,
        x,
        y,
        pathElements: merkleProof.pathElements,
        pathIndices: merkleProof.pathIndices,
      });
      return { nonce, x, y, proof };
    };

    const bobCheck = await spendFor(bob.address, 8001n);
    const charlieCheck = await spendFor(charlie.address, 8002n);
    const daveCheck = await spendFor(dave.address, 8003n);

    const bobTx = offlineCash
      .connect(bob)
      .redeemNote(
        merkleProof.root,
        note.nullifier,
        bob.address,
        bobCheck.nonce,
        bobCheck.y,
        bobCheck.proof.pA,
        bobCheck.proof.pB,
        bobCheck.proof.pC
      );
    await expect(bobTx).to.changeEtherBalance(bob, NOTE_VALUE);
    await expect(bobTx)
      .to.emit(offlineCash, "Redeemed")
      .withArgs(note.nullifier, bob.address);

    const charlieTx = offlineCash
      .connect(charlie)
      .redeemNote(
        merkleProof.root,
        note.nullifier,
        charlie.address,
        charlieCheck.nonce,
        charlieCheck.y,
        charlieCheck.proof.pA,
        charlieCheck.proof.pB,
        charlieCheck.proof.pC
      );
    await expect(charlieTx).to.changeEtherBalance(charlie, NOTE_VALUE);
    await expect(charlieTx)
      .to.emit(offlineCash, "CascadeSlashStep")
      .withArgs(note.nullifier, alice.address, 0, NOTE_VALUE);
    await expect(charlieTx)
      .to.emit(offlineCash, "DoubleSpendSlashed")
      .withArgs(note.nullifier, alice.address, charlie.address, NOTE_VALUE, 0n);

    expect(await offlineCash.bonds(alice.address)).to.equal(0n);
    expect(await offlineCash.bonds(eve.address)).to.equal(HALF_NOTE);
    expect(await offlineCash.bonds(frank.address)).to.equal(NOTE_VALUE);

    const daveTx = offlineCash
      .connect(dave)
      .redeemNote(
        merkleProof.root,
        note.nullifier,
        dave.address,
        daveCheck.nonce,
        daveCheck.y,
        daveCheck.proof.pA,
        daveCheck.proof.pB,
        daveCheck.proof.pC
      );
    await expect(daveTx).to.changeEtherBalance(dave, NOTE_VALUE);
    await expect(daveTx)
      .to.emit(offlineCash, "CascadeSlashStep")
      .withArgs(note.nullifier, eve.address, 1, HALF_NOTE);
    await expect(daveTx)
      .to.emit(offlineCash, "CascadeSlashStep")
      .withArgs(note.nullifier, frank.address, 2, HALF_NOTE);
    await expect(daveTx)
      .to.emit(offlineCash, "DoubleSpendSlashed")
      .withArgs(note.nullifier, alice.address, dave.address, NOTE_VALUE, 0n);

    expect(await offlineCash.bonds(alice.address)).to.equal(0n);
    expect(await offlineCash.bonds(eve.address)).to.equal(0n);
    expect(await offlineCash.bonds(frank.address)).to.equal(HALF_NOTE);
    expect(await offlineCash.vouchLimit(eve.address, alice.address)).to.equal(0n);
    expect(await offlineCash.vouchLimit(frank.address, eve.address)).to.equal(HALF_NOTE);
    expect(await offlineCash.cheaterOf(note.nullifier)).to.equal(alice.address);

    await expect(
      offlineCash
        .connect(dave)
        .redeemNote(
          merkleProof.root,
          note.nullifier,
          dave.address,
          daveCheck.nonce,
          daveCheck.y,
          daveCheck.proof.pA,
          daveCheck.proof.pB,
          daveCheck.proof.pC
        )
    ).to.be.revertedWith("Replay detected");
  });

  it("9. Honest anonymous 2-hop chain (Alice -> Bob -> Charlie): Charlie redeems via redeemChain without revealing Alice or Bob", async function () {
    await offlineCash.connect(alice).depositBond({ value: NOTE_VALUE });
    await offlineCash.connect(eve).depositBond({ value: NOTE_VALUE });
    await offlineCash.connect(bob).depositBond({ value: NOTE_VALUE });

    const note = await mintNoteFor(alice);
    const eveId = await registerIdentityFor(eve);
    const bobId = await registerIdentityFor(bob);

    expect(bobId.leafIndex).to.equal(1);
    const noteTree = buildMerkleTree([note.C], hash2);
    const idTree = buildMerkleTree([eveId.idCommit, bobId.idCommit], hash2);
    expect(await offlineCash.getCurrentIdRoot()).to.equal(idTree.root);

    const hopSalt = randomFieldElement();
    const a1 = randomFieldElement();
    const hopCommit = hash3(hopSalt, a1, bobId.b1);
    const nonce0 = 9001n;

    const noteProof = noteTree.getProof(note.leafIndex);
    const x0 = computeHop0ChallengeX(hopCommit, nonce0);
    const y0 = computeY(note.a, x0, note.b);
    const hop0Proof = await generateSpendProof({
      s: note.s,
      a: note.a,
      b: note.b,
      root: noteProof.root,
      nullifier: note.nullifier,
      x: x0,
      y: y0,
      pathElements: noteProof.pathElements,
      pathIndices: noteProof.pathIndices,
    });

    const idProof = idTree.getProof(bobId.leafIndex);
    const nonce1 = 9002n;
    const x1 = computeChallengeX(charlie.address, nonce1);
    const y1 = computeY(a1, x1, bobId.b1);
    const hop1Proof = await generateHopProof({
      idSecret: bobId.idSecret,
      idSalt: bobId.idSalt,
      b1: bobId.b1,
      idPathElements: idProof.pathElements,
      idPathIndices: idProof.pathIndices,
      hopSalt,
      a1,
      idRoot: idProof.root,
      hopCommit,
      x1,
      y1,
    });

    const h0 = {
      root: noteProof.root,
      nullifier: note.nullifier,
      hopCommit,
      nonce0,
      y0,
      proof: { pA: hop0Proof.pA, pB: hop0Proof.pB, pC: hop0Proof.pC },
    };
    const h1 = {
      idRoot: idProof.root,
      recipient: charlie.address,
      nonce1,
      y1,
      proof: { pA: hop1Proof.pA, pB: hop1Proof.pB, pC: hop1Proof.pC },
    };

    const redeemTx = await offlineCash.connect(charlie).redeemChain(h0, h1);
    await expect(redeemTx).to.changeEtherBalance(charlie, NOTE_VALUE);
    await expect(redeemTx)
      .to.emit(offlineCash, "ChainRedeemed")
      .withArgs(note.nullifier, hopCommit, charlie.address);

    const receipt = await redeemTx.wait();
    const aliceHex = alice.address.slice(2).toLowerCase();
    const bobHex = bob.address.slice(2).toLowerCase();
    const txDataLower = redeemTx.data.toLowerCase();
    const logsBlob = JSON.stringify(receipt.logs).toLowerCase();

    expect(txDataLower).to.not.include(aliceHex);
    expect(txDataLower).to.not.include(bobHex);
    expect(logsBlob).to.not.include(aliceHex);
    expect(logsBlob).to.not.include(bobHex);

    expect(await offlineCash.bonds(alice.address)).to.equal(NOTE_VALUE);
    expect(await offlineCash.bonds(bob.address)).to.equal(NOTE_VALUE);
  });

  it("10. Fork at Hop 0 (Alice cheats, Bob is honest): detects ChainForkDetected(nullifier, 0, alice), slashes Alice, preserves Bob's bond", async function () {
    await offlineCash.connect(alice).depositBond({ value: NOTE_VALUE });
    await offlineCash.connect(bob).depositBond({ value: NOTE_VALUE });

    const note = await mintNoteFor(alice);
    const bobId = await registerIdentityFor(bob);

    const noteTree = buildMerkleTree([note.C], hash2);
    const idTree = buildMerkleTree([bobId.idCommit], hash2);
    const noteProof = noteTree.getProof(note.leafIndex);
    const idProof = idTree.getProof(bobId.leafIndex);

    const nonceDave = 10001n;
    const xDave = computeChallengeX(dave.address, nonceDave);
    const yDave = computeY(note.a, xDave, note.b);
    const daveProof = await generateSpendProof({
      s: note.s,
      a: note.a,
      b: note.b,
      root: noteProof.root,
      nullifier: note.nullifier,
      x: xDave,
      y: yDave,
      pathElements: noteProof.pathElements,
      pathIndices: noteProof.pathIndices,
    });

    const hopSalt = randomFieldElement();
    const a1 = randomFieldElement();
    const hopCommit = hash3(hopSalt, a1, bobId.b1);
    const nonce0 = 10002n;
    const x0 = computeHop0ChallengeX(hopCommit, nonce0);
    const y0 = computeY(note.a, x0, note.b);
    const hop0Proof = await generateSpendProof({
      s: note.s,
      a: note.a,
      b: note.b,
      root: noteProof.root,
      nullifier: note.nullifier,
      x: x0,
      y: y0,
      pathElements: noteProof.pathElements,
      pathIndices: noteProof.pathIndices,
    });

    const nonce1 = 10003n;
    const x1 = computeChallengeX(charlie.address, nonce1);
    const y1 = computeY(a1, x1, bobId.b1);
    const hop1Proof = await generateHopProof({
      idSecret: bobId.idSecret,
      idSalt: bobId.idSalt,
      b1: bobId.b1,
      idPathElements: idProof.pathElements,
      idPathIndices: idProof.pathIndices,
      hopSalt,
      a1,
      idRoot: idProof.root,
      hopCommit,
      x1,
      y1,
    });

    await expect(
      offlineCash
        .connect(dave)
        .redeemNote(
          noteProof.root,
          note.nullifier,
          dave.address,
          nonceDave,
          yDave,
          daveProof.pA,
          daveProof.pB,
          daveProof.pC
        )
    ).to.changeEtherBalance(dave, NOTE_VALUE);

    const h0 = {
      root: noteProof.root,
      nullifier: note.nullifier,
      hopCommit,
      nonce0,
      y0,
      proof: { pA: hop0Proof.pA, pB: hop0Proof.pB, pC: hop0Proof.pC },
    };
    const h1 = {
      idRoot: idProof.root,
      recipient: charlie.address,
      nonce1,
      y1,
      proof: { pA: hop1Proof.pA, pB: hop1Proof.pB, pC: hop1Proof.pC },
    };

    const forkTx = offlineCash.connect(charlie).redeemChain(h0, h1);
    await expect(forkTx).to.changeEtherBalance(charlie, NOTE_VALUE);
    await expect(forkTx)
      .to.emit(offlineCash, "ChainForkDetected")
      .withArgs(note.nullifier, 0, alice.address);
    await expect(forkTx)
      .to.emit(offlineCash, "CascadeSlashStep")
      .withArgs(note.nullifier, alice.address, 0, NOTE_VALUE);
    await expect(forkTx)
      .to.emit(offlineCash, "DoubleSpendSlashed")
      .withArgs(note.nullifier, alice.address, charlie.address, NOTE_VALUE, 0n);

    expect(await offlineCash.bonds(alice.address)).to.equal(0n);
    expect(await offlineCash.bonds(bob.address)).to.equal(NOTE_VALUE);
  });

  it("11. Fork at Hop 1 (Alice honest, Bob double-forwards): detects ChainForkDetected(nullifier, 1, bob), cascades Bob + Eve, keeps Alice anonymous & unslashed", async function () {
    await offlineCash.connect(alice).depositBond({ value: NOTE_VALUE });
    await offlineCash.connect(bob).depositBond({ value: HALF_NOTE });
    await offlineCash.connect(eve).depositBond({ value: NOTE_VALUE });
    await offlineCash.connect(eve).vouch(bob.address, NOTE_VALUE);

    const note = await mintNoteFor(alice);
    const bobId = await registerIdentityFor(bob);

    const noteTree = buildMerkleTree([note.C], hash2);
    const idTree = buildMerkleTree([bobId.idCommit], hash2);
    const noteProof = noteTree.getProof(note.leafIndex);
    const idProof = idTree.getProof(bobId.leafIndex);

    const hopSalt = randomFieldElement();
    const a1 = randomFieldElement();
    const hopCommit = hash3(hopSalt, a1, bobId.b1);
    const nonce0 = 11000n;
    const x0 = computeHop0ChallengeX(hopCommit, nonce0);
    const y0 = computeY(note.a, x0, note.b);
    const hop0Proof = await generateSpendProof({
      s: note.s,
      a: note.a,
      b: note.b,
      root: noteProof.root,
      nullifier: note.nullifier,
      x: x0,
      y: y0,
      pathElements: noteProof.pathElements,
      pathIndices: noteProof.pathIndices,
    });

    const h0 = {
      root: noteProof.root,
      nullifier: note.nullifier,
      hopCommit,
      nonce0,
      y0,
      proof: { pA: hop0Proof.pA, pB: hop0Proof.pB, pC: hop0Proof.pC },
    };

    const makeHop1 = async (recipientAddr, nonce1) => {
      const x1 = computeChallengeX(recipientAddr, nonce1);
      const y1 = computeY(a1, x1, bobId.b1);
      const hop1Proof = await generateHopProof({
        idSecret: bobId.idSecret,
        idSalt: bobId.idSalt,
        b1: bobId.b1,
        idPathElements: idProof.pathElements,
        idPathIndices: idProof.pathIndices,
        hopSalt,
        a1,
        idRoot: idProof.root,
        hopCommit,
        x1,
        y1,
      });
      return {
        idRoot: idProof.root,
        recipient: recipientAddr,
        nonce1,
        y1,
        proof: { pA: hop1Proof.pA, pB: hop1Proof.pB, pC: hop1Proof.pC },
      };
    };

    const h1Charlie = await makeHop1(charlie.address, 11001n);
    const h1Dave = await makeHop1(dave.address, 11002n);

    const charlieTx = await offlineCash.connect(charlie).redeemChain(h0, h1Charlie);
    await expect(charlieTx).to.changeEtherBalance(charlie, NOTE_VALUE);
    await expect(charlieTx)
      .to.emit(offlineCash, "ChainRedeemed")
      .withArgs(note.nullifier, hopCommit, charlie.address);

    const daveTx = await offlineCash.connect(dave).redeemChain(h0, h1Dave);
    await expect(daveTx).to.changeEtherBalance(dave, NOTE_VALUE);
    await expect(daveTx)
      .to.emit(offlineCash, "ChainForkDetected")
      .withArgs(note.nullifier, 1, bob.address);
    await expect(daveTx)
      .to.emit(offlineCash, "CascadeSlashStep")
      .withArgs(note.nullifier, bob.address, 0, HALF_NOTE);
    await expect(daveTx)
      .to.emit(offlineCash, "CascadeSlashStep")
      .withArgs(note.nullifier, eve.address, 1, HALF_NOTE);
    await expect(daveTx)
      .to.emit(offlineCash, "DoubleSpendSlashed")
      .withArgs(note.nullifier, bob.address, dave.address, NOTE_VALUE, 0n);

    expect(await offlineCash.bonds(bob.address)).to.equal(0n);
    expect(await offlineCash.bonds(eve.address)).to.equal(HALF_NOTE);
    expect(await offlineCash.bonds(alice.address)).to.equal(NOTE_VALUE);

    const daveReceipt = await daveTx.wait();
    const aliceHex = alice.address.slice(2).toLowerCase();
    expect(daveTx.data.toLowerCase()).to.not.include(aliceHex);
    expect(JSON.stringify(daveReceipt.logs).toLowerCase()).to.not.include(aliceHex);
  });

  it("12. Anti-frontrunning bond withdrawal timelock: pending withdraw blocks new mints, fails early, still gets slashed on double-spend, and pays 0 after 14 days", async function () {
    await offlineCash.connect(alice).depositBond({ value: NOTE_VALUE });
    const note = await mintNoteFor(alice);

    // Alice requests to withdraw her full 0.01 ETH bond
    await expect(offlineCash.connect(alice).requestWithdrawBond(NOTE_VALUE)).to.emit(
      offlineCash,
      "WithdrawRequested"
    );

    // Available bond immediately drops to 0, while full bond remains 0.01 ETH
    expect(await offlineCash.getAvailableBond(alice.address)).to.equal(0n);
    expect(await offlineCash.bonds(alice.address)).to.equal(NOTE_VALUE);

    // Executing early reverts with "Timelock active"
    await expect(
      offlineCash.connect(alice).executeWithdrawBond()
    ).to.be.revertedWith("Timelock active");

    // Trying to mint a 2nd note fails with "Insufficient coverage"
    const secondPrep = await prepareMint(alice);
    await expect(
      offlineCash
        .connect(alice)
        .mintNote(
          secondPrep.C,
          secondPrep.mintProof.pA,
          secondPrep.mintProof.pB,
          secondPrep.mintProof.pC,
          { value: NOTE_VALUE }
        )
    ).to.be.revertedWith("Insufficient coverage");

    // Alice double-spends her 1st note to Bob and Charlie
    const tree = buildMerkleTree([note.C], hash2);
    const merkleProof = tree.getProof(note.leafIndex);

    const xBob = computeChallengeX(bob.address, 12001n);
    const yBob = computeY(note.a, xBob, note.b);
    const bobProof = await generateSpendProof({
      s: note.s,
      a: note.a,
      b: note.b,
      root: merkleProof.root,
      nullifier: note.nullifier,
      x: xBob,
      y: yBob,
      pathElements: merkleProof.pathElements,
      pathIndices: merkleProof.pathIndices,
    });
    await expect(
      offlineCash
        .connect(bob)
        .redeemNote(
          merkleProof.root,
          note.nullifier,
          bob.address,
          12001n,
          yBob,
          bobProof.pA,
          bobProof.pB,
          bobProof.pC
        )
    ).to.changeEtherBalance(bob, NOTE_VALUE);

    const xCharlie = computeChallengeX(charlie.address, 12002n);
    const yCharlie = computeY(note.a, xCharlie, note.b);
    const charlieProof = await generateSpendProof({
      s: note.s,
      a: note.a,
      b: note.b,
      root: merkleProof.root,
      nullifier: note.nullifier,
      x: xCharlie,
      y: yCharlie,
      pathElements: merkleProof.pathElements,
      pathIndices: merkleProof.pathIndices,
    });

    // Charlie slashes Alice's FULL bond despite her active withdraw request!
    await expect(
      offlineCash
        .connect(charlie)
        .redeemNote(
          merkleProof.root,
          note.nullifier,
          charlie.address,
          12002n,
          yCharlie,
          charlieProof.pA,
          charlieProof.pB,
          charlieProof.pC
        )
    ).to.changeEtherBalance(charlie, NOTE_VALUE);

    expect(await offlineCash.bonds(alice.address)).to.equal(0n);

    // Advance 14 days -> Alice calls executeWithdrawBond and receives 0 ETH
    await advanceTime(14 * DAY + 1);
    const withdrawTx = offlineCash.connect(alice).executeWithdrawBond();
    await expect(withdrawTx).to.changeEtherBalance(alice, 0n);
    await expect(withdrawTx)
      .to.emit(offlineCash, "BondWithdrawn")
      .withArgs(alice.address, 0n);
    expect(await offlineCash.bonds(alice.address)).to.equal(0n);
  });

  it("13. Anti-frontrunning vouch reduction timelock: Eve's pending reduction still gets slashed on Bob's Hop-1 fork, then finalizes after 14 days", async function () {
    await offlineCash.connect(alice).depositBond({ value: NOTE_VALUE });
    await offlineCash.connect(bob).depositBond({ value: HALF_NOTE });
    await offlineCash.connect(eve).depositBond({ value: NOTE_VALUE });
    await offlineCash.connect(eve).vouch(bob.address, NOTE_VALUE);

    const note = await mintNoteFor(alice);
    const bobId = await registerIdentityFor(bob);

    const noteTree = buildMerkleTree([note.C], hash2);
    const idTree = buildMerkleTree([bobId.idCommit], hash2);
    const noteProof = noteTree.getProof(note.leafIndex);
    const idProof = idTree.getProof(bobId.leafIndex);

    const hopSalt = randomFieldElement();
    const a1 = randomFieldElement();
    const hopCommit = hash3(hopSalt, a1, bobId.b1);
    const nonce0 = 13000n;
    const x0 = computeHop0ChallengeX(hopCommit, nonce0);
    const y0 = computeY(note.a, x0, note.b);
    const hop0Proof = await generateSpendProof({
      s: note.s,
      a: note.a,
      b: note.b,
      root: noteProof.root,
      nullifier: note.nullifier,
      x: x0,
      y: y0,
      pathElements: noteProof.pathElements,
      pathIndices: noteProof.pathIndices,
    });
    const h0 = {
      root: noteProof.root,
      nullifier: note.nullifier,
      hopCommit,
      nonce0,
      y0,
      proof: { pA: hop0Proof.pA, pB: hop0Proof.pB, pC: hop0Proof.pC },
    };

    const makeHop1 = async (recipientAddr, nonce1) => {
      const x1 = computeChallengeX(recipientAddr, nonce1);
      const y1 = computeY(a1, x1, bobId.b1);
      const hop1Proof = await generateHopProof({
        idSecret: bobId.idSecret,
        idSalt: bobId.idSalt,
        b1: bobId.b1,
        idPathElements: idProof.pathElements,
        idPathIndices: idProof.pathIndices,
        hopSalt,
        a1,
        idRoot: idProof.root,
        hopCommit,
        x1,
        y1,
      });
      return {
        idRoot: idProof.root,
        recipient: recipientAddr,
        nonce1,
        y1,
        proof: { pA: hop1Proof.pA, pB: hop1Proof.pB, pC: hop1Proof.pC },
      };
    };

    const h1Charlie = await makeHop1(charlie.address, 13001n);
    const h1Dave = await makeHop1(dave.address, 13002n);

    // Eve tries to front-run by directly calling vouch(bob, 0) -> must revert
    await expect(
      offlineCash.connect(eve).vouch(bob.address, 0n)
    ).to.be.revertedWith("Use requestVouchReduction");

    // Eve submits requestVouchReduction(bob, 0) BEFORE Dave reaches the chain
    await expect(
      offlineCash.connect(eve).requestVouchReduction(bob.address, 0n)
    ).to.emit(offlineCash, "VouchReductionRequested");
    expect(await offlineCash.getAvailableVouch(eve.address, bob.address)).to.equal(0n);
    expect(await offlineCash.vouchLimit(eve.address, bob.address)).to.equal(NOTE_VALUE);

    // Charlie redeems first
    await expect(
      offlineCash.connect(charlie).redeemChain(h0, h1Charlie)
    ).to.changeEtherBalance(charlie, NOTE_VALUE);

    // Dave redeems second -> STILL slashes Bob (-0.005) AND Eve (-0.005) despite Eve's pending reduction!
    const daveTx = offlineCash.connect(dave).redeemChain(h0, h1Dave);
    await expect(daveTx).to.changeEtherBalance(dave, NOTE_VALUE);
    await expect(daveTx)
      .to.emit(offlineCash, "ChainForkDetected")
      .withArgs(note.nullifier, 1, bob.address);
    await expect(daveTx)
      .to.emit(offlineCash, "CascadeSlashStep")
      .withArgs(note.nullifier, bob.address, 0, HALF_NOTE);
    await expect(daveTx)
      .to.emit(offlineCash, "CascadeSlashStep")
      .withArgs(note.nullifier, eve.address, 1, HALF_NOTE);

    expect(await offlineCash.bonds(bob.address)).to.equal(0n);
    expect(await offlineCash.bonds(eve.address)).to.equal(HALF_NOTE);

    // Executing vouch reduction early fails with "Timelock active"
    await expect(
      offlineCash.connect(eve).executeVouchReduction(bob.address)
    ).to.be.revertedWith("Timelock active");

    // After 14 days Eve finalizes vouch reduction -> vouchLimit drops to 0
    await advanceTime(14 * DAY + 1);
    await expect(offlineCash.connect(eve).executeVouchReduction(bob.address))
      .to.emit(offlineCash, "VouchUpdated")
      .withArgs(eve.address, bob.address, 0n);
    expect(await offlineCash.vouchLimit(eve.address, bob.address)).to.equal(0n);
  });

  it("14. Epoch expiry & clean bond withdrawal: expired Epoch-0 note reverts ('Epoch expired'), and Alice withdraws her full 0.01 ETH", async function () {
    await offlineCash.connect(alice).depositBond({ value: NOTE_VALUE });
    const note = await mintNoteFor(alice);
    expect(note.epoch).to.equal(0);

    await offlineCash.connect(alice).requestWithdrawBond(NOTE_VALUE);

    const tree = buildMerkleTree([note.C], hash2);
    const merkleProof = tree.getProof(note.leafIndex);
    const xBob = computeChallengeX(bob.address, 14001n);
    const yBob = computeY(note.a, xBob, note.b);
    const bobProof = await generateSpendProof({
      s: note.s,
      a: note.a,
      b: note.b,
      root: merkleProof.root,
      nullifier: note.nullifier,
      x: xBob,
      y: yBob,
      pathElements: merkleProof.pathElements,
      pathIndices: merkleProof.pathIndices,
    });

    // Advance 15 days -> past Epoch 0 expiry (14 days) AND past 14-day withdrawal timelock
    await advanceTime(15 * DAY);

    // Bob's redemption of the expired Epoch-0 note must revert
    await expect(
      offlineCash
        .connect(bob)
        .redeemNote(
          merkleProof.root,
          note.nullifier,
          bob.address,
          14001n,
          yBob,
          bobProof.pA,
          bobProof.pB,
          bobProof.pC
        )
    ).to.be.revertedWith("Epoch expired");

    // Alice cleanly withdraws her 0.01 ETH bond
    const withdrawTx = offlineCash.connect(alice).executeWithdrawBond();
    await expect(withdrawTx).to.changeEtherBalance(alice, NOTE_VALUE);
    await expect(withdrawTx)
      .to.emit(offlineCash, "BondWithdrawn")
      .withArgs(alice.address, NOTE_VALUE);
    expect(await offlineCash.bonds(alice.address)).to.equal(0n);
  });

  it("15. Cross-epoch Hop-1 forwarding protection: Bob's Epoch-0 ID cannot forward Alice's Epoch-1 note ('Epoch mismatch')", async function () {
    await offlineCash.connect(alice).depositBond({ value: NOTE_VALUE });
    await offlineCash.connect(bob).depositBond({ value: NOTE_VALUE });

    // Epoch 0: Bob registers his ID and requests bond withdrawal (unlocks at day 14)
    const bobId0 = await registerIdentityFor(bob);
    expect(bobId0.epoch).to.equal(0);
    await offlineCash.connect(bob).requestWithdrawBond(NOTE_VALUE);

    // Advance 8 days -> now in Epoch 1 (Bob's Epoch-0 idRoot still unexpired until day 14!)
    await advanceTime(8 * DAY);
    expect(await offlineCash.currentEpoch()).to.equal(1n);

    // Epoch 1: Alice mints a note into Epoch 1's fresh Merkle tree (leafIndex = 0)
    const note1 = await mintNoteFor(alice);
    expect(note1.epoch).to.equal(1);
    expect(note1.leafIndex).to.equal(0);

    const noteTree1 = buildMerkleTree([note1.C], hash2);
    const idTree0 = buildMerkleTree([bobId0.idCommit], hash2);
    const noteProof1 = noteTree1.getProof(0);
    const idProof0 = idTree0.getProof(0);

    expect(await offlineCash.rootEpoch(noteProof1.root)).to.equal(1n);
    expect(await offlineCash.idRootEpoch(idProof0.root)).to.equal(0n);

    // Bob tries to forward Alice's Epoch-1 note using his old Epoch-0 idRoot
    const hopSalt = randomFieldElement();
    const a1 = randomFieldElement();
    const hopCommit = hash3(hopSalt, a1, bobId0.b1);
    const nonce0 = 15001n;
    const x0 = computeHop0ChallengeX(hopCommit, nonce0);
    const y0 = computeY(note1.a, x0, note1.b);
    const hop0Proof = await generateSpendProof({
      s: note1.s,
      a: note1.a,
      b: note1.b,
      root: noteProof1.root,
      nullifier: note1.nullifier,
      x: x0,
      y: y0,
      pathElements: noteProof1.pathElements,
      pathIndices: noteProof1.pathIndices,
    });

    const nonce1 = 15002n;
    const x1 = computeChallengeX(charlie.address, nonce1);
    const y1 = computeY(a1, x1, bobId0.b1);
    const hop1Proof = await generateHopProof({
      idSecret: bobId0.idSecret,
      idSalt: bobId0.idSalt,
      b1: bobId0.b1,
      idPathElements: idProof0.pathElements,
      idPathIndices: idProof0.pathIndices,
      hopSalt,
      a1,
      idRoot: idProof0.root,
      hopCommit,
      x1,
      y1,
    });

    const h0 = {
      root: noteProof1.root,
      nullifier: note1.nullifier,
      hopCommit,
      nonce0,
      y0,
      proof: { pA: hop0Proof.pA, pB: hop0Proof.pB, pC: hop0Proof.pC },
    };
    const h1 = {
      idRoot: idProof0.root,
      recipient: charlie.address,
      nonce1,
      y1,
      proof: { pA: hop1Proof.pA, pB: hop1Proof.pB, pC: hop1Proof.pC },
    };

    await expect(
      offlineCash.connect(charlie).redeemChain(h0, h1)
    ).to.be.revertedWith("Epoch mismatch");
  });
});
