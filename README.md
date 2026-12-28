# zk-offline-cash

> [!CAUTION]
> **Research Prototype & Economic Post-Mortem.** Contains a documented critical economic exploit ([`test/SelfDoubleSpendPoC.test.js`](./test/SelfDoubleSpendPoC.test.js)) and uses BN254. Unaudited — for educational/testnet use only, do not deploy to mainnet.

**An experimental 2-hop Chaumian offline cash research prototype on Ethereum exploring RLN-style algebraic double-spend attribution, cascading Web of Trust slashing, epoch-scoped timelocks — and the fundamental economic and cryptographic reasons why this design is unsafe for production.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Solidity](https://img.shields.io/badge/Solidity-0.8.24-363636.svg)](./contracts/OfflineCash.sol)
[![Circom](https://img.shields.io/badge/Circom-2.x%20Groth16%20BN254-6c5ce7.svg)](./circuits)
[![Tests](https://img.shields.io/badge/Hardhat%20Tests-16%2F16%20Passing%20(incl.%20Exploit%20PoC)-e67e22.svg)](./test)

`zk-offline-cash` is a working zero-knowledge protocol prototype and offline-first Progressive Web App (PWA) built to explore peer-to-peer ETH transfers **without internet connectivity** over static or animated QR codes. While honest payers and intermediate forwarders remain anonymous on-chain and conflicting redemptions trigger algebraic address recovery over the BN254 scalar field, **this design does not provide guaranteed victim compensation or economic finality**. The smart contracts, circuits, and precompiled artifacts are intentionally frozen in their vulnerable prototype state as a reproducible post-mortem — see [**Known Critical Flaws & Post-Mortem**](#known-critical-flaws--post-mortem) below.

> **New here?** Read the plain-English walkthrough & post-mortem overview in [**`docs/HOW_IT_WORKS.md`**](./docs/HOW_IT_WORKS.md) (or click **? Demo Guide** inside the web app), and inspect the reproducible exploit test in [**`test/SelfDoubleSpendPoC.test.js`**](./test/SelfDoubleSpendPoC.test.js).

---

## Tech Stack

| Layer | Implementation |
| --- | --- |
| **ZK Circuits** | Circom 2.x (`mint.circom`, `spend.circom`, `hop.circom`), Groth16 over BN254 *(deprecated/unsafe curve — see Post-Mortem)* |
| **Hash & Trees** | Poseidon (`PoseidonT3` bytecode on-chain, `circomlibjs` & `poseidon-lite` off-chain), per-epoch Depth-8 Incremental Merkle Trees |
| **Smart Contracts** | Solidity `0.8.24` (`OfflineCash.sol` + `MintVerifier`, `SpendVerifier`, `HopVerifier`), Hardhat, Base Sepolia testnet ready |
| **Offline Client** | React 19 + Vite + Workbox PWA, in-browser `snarkjs` WASM proving/verification, animated multi-frame QR (`ZKC`), `localStorage` check persistence, local-clock expiry checks, and local nullifier replay/double-spend DB |

---

## End-to-End Protocol Lifecycle (Prototype Mechanics)

```mermaid
flowchart LR
    subgraph Online_Setup["1. Online Preparation (Epoch e)"]
        A1["Alice: depositBond() + mintNote(C, pi_mint)"]
        B1["Bob: depositBond() / WoT vouch + registerIdentity(idCommit, pi_id)"]
        S1["Clients sync epoch Merkle leaves, valid roots & epoch params locally"]
        A1 --> S1
        B1 --> S1
    end

    subgraph Offline_Hop0["2. Hop 0 — Offline QR (Airplane Mode)"]
        B2["Bob creates one-time hopCommit = Poseidon(hopSalt, a1, b1) + nonce0"]
        A2["Alice computes x0, y0 = a*x0 + b and proves spend.circom in WASM"]
        B3["Bob verifies pi_hop0, expiry & local nullifier DB offline (0 RPC)"]
        B2 --> A2 --> B3
    end

    subgraph Offline_Hop1["3. Hop 1 — Offline Animated QR (Airplane Mode)"]
        C1["Charlie generates challenge (recipient, nonce1)"]
        B4["Bob computes x1, y1 = a1*x1 + b1 and proves hop.circom in WASM"]
        C2["Charlie scans 5-frame ZKC QR, verifies locally & saves to localStorage"]
        C1 --> B4 --> C2
    end

    subgraph Online_Settle["4. Online Settlement & Fork Attribution"]
        R1["Claimant submits redeemChain(h0, h1) before epochExpiresAt(e)"]
        OK["First spend: pays NOTE_VALUE to recipient; Alice & Bob stay anonymous"]
        F0["Hop-0 Fork: recovers Alice from (x0, y0) pair -> ChainForkDetected(0, Alice) -> slashes Alice/WoT"]
        F1["Hop-1 Fork: recovers Bob from (x1, y1) pair -> ChainForkDetected(1, Bob) -> cascades Bob -> Eve -> Frank"]
        R1 -->|First spend| OK
        R1 -->|Hop-0 conflict| F0
        R1 -->|Hop-1 conflict| F1
    end

    Online_Setup --> Offline_Hop0 --> Offline_Hop1 --> Online_Settle
```

---

## Protocol Math & Cryptographic Design

### 1. Field Equations (BN254 Scalar Field)

All arithmetic inside the circuits and on-chain recovery operates modulo the BN254 scalar field order:

$$
R = 21888242871839275222246405745257275088548364400416034343698204186575808495617
$$

- **Note Commitment (`mintNote`):** Alice samples secret randomness $`s, a \leftarrow \mathbb{F}_R^*`$, encodes her Ethereum address as $`b = \text{uint160}(\text{address}_{\text{Alice}}) \in \mathbb{F}_R`$, and inserts leaf $C$ into the current epoch's Note Merkle Tree: $`C = \text{Poseidon}_3(s, a, b)`$
- **Deterministic Nullifier:** $`\text{nullifier} = \text{Poseidon}_2(s, C)`$
- **Direct 1-Hop Spend Challenge & Linear Equation (`redeemNote`):** Given a recipient address and fresh `nonce`: <br>
  $`x = \text{keccak256}(\text{abi.encodePacked}(\text{recipient}, \text{nonce})) \bmod R, \qquad y = a \cdot x + b \pmod{R}`$ <br>
  A single honest redemption reveals only one point $(x, y)$ on the secret line $L(X) = aX + b$. Because $a$ is uniform in $`\mathbb{F}_R^*`$, $(x, y)$ is information-theoretically independent of Alice's identity $b$.
- **Algebraic Cheater Recovery on Double-Spend (`_recoverCheater`):** If the same nullifier is redeemed with two distinct challenges $`(x_1, y_1)`$ and $`(x_2, y_2)`$ where $`x_1 \neq x_2`$, `OfflineCash.sol` solves the two-point linear system over $`\mathbb{F}_R`$ using Fermat's Little Theorem ($`(x_2 - x_1)^{-1} \equiv (x_2 - x_1)^{R - 2} \pmod{R}`$): <br>
  $`a = (y_2 - y_1) \cdot (x_2 - x_1)^{-1} \bmod R, \qquad b = (y_1 - a \cdot x_1) \bmod R`$ <br>
  $`\text{cheater} = \text{address}(\text{uint160}(b))`$
- **2-Hop Anonymous Chaining (`redeemChain`):**
  1. Forwarder Bob registers an identity leaf in the same epoch's Identity Merkle Tree (reusing `mint.circom` / `MintVerifier`): <br>
     $`\text{idCommit} = \text{Poseidon}_3(\text{idSecret}, \text{idSalt}, b_1), \qquad b_1 = \text{uint160}(\text{address}_{\text{Bob}})`$
  2. To receive a forwardable Hop-0 check offline, Bob samples ephemeral secrets $`(\text{hopSalt}, a_1)`$ and hands Alice a one-time commitment and nonce (`nonce0`): $`\text{hopCommit} = \text{Poseidon}_3(\text{hopSalt}, a_1, b_1)`$
  3. **Hop 0 (`spend.circom`):** Alice evaluates her line on a domain-separated challenge bound to `hopCommit`: <br>
     $`x_0 = \text{keccak256}(\text{abi.encodePacked}(\text{"HOP0"}, \text{hopCommit}, \text{nonce}_0)) \bmod R, \qquad y_0 = a \cdot x_0 + b \pmod{R}`$
  4. **Hop 1 (`hop.circom`):** When forwarding to Charlie (`(recipient, nonce1)`), Bob proves `idCommit` inclusion in `idRoot`, consistency of `hopCommit` with the same $`b_1`$, and evaluates his one-time line: <br>
     $`x_1 = \text{keccak256}(\text{abi.encodePacked}(\text{recipient}, \text{nonce}_1)) \bmod R, \qquad y_1 = a_1 \cdot x_1 + b_1 \pmod{R}`$

### 2. ZK Circuit Summary

| Circuit | Verifier Contract | Private Inputs | Public Inputs | Non-Linear Constraints | Linear Constraints | Total R1CS | QAP Domain |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: |
| [`circuits/mint.circom`](./circuits/mint.circom) | `MintVerifier` *(shared by `mintNote` & `registerIdentity`)* | `s`, `a` (2) | `b`, `C` (2) | **264** | 341 | 605 | $2^{10}$ (1,024) |
| [`circuits/spend.circom`](./circuits/spend.circom) | `SpendVerifier` *(1-hop spend & Hop 0)* | `s`, `a`, `b`, `pathElements[8]`, `pathIndices[8]` (19) | `root`, `nullifier`, `x`, `y` (4) | **2,476** | 2,807 | 5,283 | $2^{13}$ (8,192) |
| [`circuits/hop.circom`](./circuits/hop.circom) | `HopVerifier` *(Hop 1 anonymous forwarding)* | `idSecret`, `idSalt`, `b1`, `idPathElements[8]`, `idPathIndices[8]`, `hopSalt`, `a1` (21) | `idRoot`, `hopCommit`, `x1`, `y1` (4) | **2,497** | 2,874 | 5,371 | $2^{13}$ (8,192) |

### 3. Hop 0 / Hop 1 Targeted Fork Attribution (`ChainForkDetected`)

When a claimant calls `redeemChain(h0, h1)`, `OfflineCash.sol` verifies both Groth16 proofs (`SpendVerifier` + `HopVerifier`) and classifies the state of `firstSpend[nullifier]` and `firstHop1[nullifier][hopCommit]`:

1. **First Settlement**: Neither record exists. The contract stores `firstSpend[nullifier] = (x0, y0)` and `firstHop1[nullifier][hopCommit] = (x1, y1)`, transfers `NOTE_VALUE` to `h1.recipient`, and emits `ChainRedeemed`. Neither Alice nor Bob appears in transaction calldata or event logs.
2. **Fork at Hop 0 (`ChainForkDetected(nullifier, 0, alice)`)**: `firstSpend[nullifier]` already exists, while `firstHop1[nullifier][hopCommit]` does not — meaning Alice spent the same note directly or to another forwarder. The contract interpolates `(firstSpend.x, firstSpend.y)` and `(x0, y0)` to recover **Alice**, slashes Alice's collateral/WoT up to available balances, transfers whatever is recovered to `h1.recipient`, and leaves **Bob's bond intact**.
3. **Fork at Hop 1 (`ChainForkDetected(nullifier, 1, bob)`)**: `firstHop1[nullifier][hopCommit]` already exists — meaning Alice issued Hop 0 to Bob, and Bob double-forwarded it to two distinct recipients/nonces. The contract interpolates `(firstHop1.x, firstHop1.y)` and `(x1, y1)` to recover **Bob**, cascades slashing through Bob's bond and Bob's guarantors toward `h1.recipient`, and keeps **Alice anonymous and unslashed**.
4. **Replay Protection**: Re-submitting an identical `(nullifier, x)` or `(nullifier, hopCommit, x1)` reverts with `"Replay detected"`.

### 4. Cascading Web of Trust (Depth 0 → 1 → 2) with Local Cycle & Diamond Protection

Users can mint notes backed by both personal ETH bonds and directed community vouches (`vouchLimit[guarantor][borrower]`, max `MAX_GUARANTORS = 8` direct guarantors per account):

- **Minting Check**: `getEffectiveCoverage(msg.sender) >= (mintedNotesInEpoch[msg.sender][epoch] + 1) * NOTE_VALUE`.
- **Single-Target Cycle & Diamond Protection**: `getEffectiveCoverage(target)` traverses Depth 0 (self), Depth 1 (direct guarantors), and Depth 2 (guarantors of guarantors), tracking each visited address's remaining available bond inside `CoverageState` (up to $1 + 8 + 64 = 73$ tracked accounts). Mutual vouch loops (`Eve <-> Frank`) and diamond paths (`Alice <- {Eve, Bob} <- Frank`) do not double-count the same ETH for a *single* borrower — though cross-borrower double-counting remains unsolved (see Post-Mortem).
- **Deterministic Slashing Order (`_slashCascade`)**:
  - **Depth 0**: Slashes `bonds[cheater]` first.
  - **Depth 1**: For remaining shortfall, slashes direct guarantor `g1` up to `min(rem, vouchLimit[g1][cheater], bonds[g1])`.
  - **Depth 2**: If `g1`'s edge `vouchLimit[g1][cheater]` still has capacity after exhausting `bonds[g1]`, cascades into `g2 ∈ guarantorsOf[g1]` (skipping `cheater` and `g1`) up to `min(rem, edge1Left, vouchLimit[g2][g1], bonds[g2])`, decrementing both `vouchLimit[g2][g1]` and `vouchLimit[g1][cheater]`.
  - Every step emits `CascadeSlashStep(nullifier, slashedAccount, depth, amount)` followed by `DoubleSpendSlashed(nullifier, cheater, recipient, paidAmount, shortfall)`.

### 5. Epochs & 14-Day Asymmetric Timelocks

To deter direct withdrawal front-running (calling `withdrawBond()` or revoking a vouch before offline recipients reconnect), the prototype implements:

- **Epoch Schedule**: `EPOCH_DURATION = 7 days`, `CLAIM_WINDOW = 7 days`, `WITHDRAW_DELAY = EPOCH_DURATION + CLAIM_WINDOW = 14 days`. Each epoch opens fresh Note and Identity Merkle trees (`noteTrees[epoch]`, `idTrees[epoch]`) whose roots expire at `deployTime + (epoch + 1) * 7d + 7d`.
- **Cross-Epoch Chain Guard**: `redeemChain` enforces `rootEpoch[h0.root] == idRootEpoch[h1.idRoot]` (`"Epoch mismatch"`), blocking reuse of an expiring older-epoch `idCommit` with a newer-epoch note.
- **Asymmetric Timelock Semantics**:
  - **Increases** (`depositBond`, `vouch` upward) take effect **immediately**.
  - **Decreases** (`requestWithdrawBond`, `requestVouchReduction`) **immediately reduce** `getAvailableBond` / `getAvailableVouch` (blocking new mints or ID registrations), while `_slashCascade` **always slashes from the full `bonds[...]` and full `vouchLimit[...]`** throughout the 14-day delay. Upon maturity, `executeWithdrawBond()` pays `min(requested, remainingBond)`.
  - *Critical caveat:* as shown in [`test/SelfDoubleSpendPoC.test.js`](./test/SelfDoubleSpendPoC.test.js), this 14-day timelock is **completely bypassed** by self-double-spending to a second address via `_handleMultiSpend`.

---

## Known Critical Flaws & Post-Mortem

This section documents the **fatal economic and cryptographic defects** discovered in `OfflineCash.sol` and its underlying assumptions. The contract and circuits are intentionally left unmodified so researchers and auditors can reproduce every failure mode directly.

### 1. Self-Double-Spend & Guarantor Draining (`_handleMultiSpend`)

Reproduced end-to-end in [**`test/SelfDoubleSpendPoC.test.js`**](./test/SelfDoubleSpendPoC.test.js).

**Attack Mechanics:**
1. Alice deposits a personal bond of `0.01 ETH` and mints a single `0.01 ETH` note. Eve (her Web of Trust guarantor) deposits `0.05 ETH` and vouches `0.05 ETH` for Alice. Contract balance: `0.07 ETH`.
2. Alice signs a cryptographically valid offline check for an honest merchant (Charlie), who accepts it offline.
3. Before Charlie comes online, Alice submits **7 consecutive `redeemNote` transactions** on the same note (`nullifier`) using 7 distinct challenges (`nonce = 1001..1007`), all paying out to her second (Sybil) address `aliceAlt`:
   - **Call #1:** Claims the `0.01 ETH` escrowed note value to `aliceAlt`.
   - **Call #2:** Enters `_handleMultiSpend`, recovers `alice.address` via `_recoverCheater`, and slashes `bonds[alice]` (`0.01 ETH`) directly into `aliceAlt` — **instantly bypassing the active 14-day withdrawal timelock**.
   - **Calls #3–#7:** Each call supplies a fresh challenge `x` not yet in `seenChallenge[nullifier][x]`, re-enters `_handleMultiSpend`, and invokes `_slashCascade`, draining `0.01 ETH` × 5 = **`0.05 ETH` of Eve's guarantor bond** straight into `aliceAlt`.
4. **Result:** `aliceAlt` receives **`0.07 ETH`** (Alice recovers her note and bond immediately and steals `0.05 ETH` net profit from Eve), both `bonds[alice]` and `bonds[eve]` drop to `0`, and when honest merchant Charlie submits his valid offline check he receives **`0 ETH`** (`DoubleSpendSlashed(..., paidAmount = 0, shortfall = 0.01 ETH)`).

**Why a Naive "1 Compensation Payout per Note" Cap Does NOT Fix This:**
It is tempting to patch `_handleMultiSpend` by capping slashing compensation to one payout per `nullifier`. That patch **fails at the protocol-design level**:
- In a pseudonymous blockchain network, the smart contract **cannot distinguish an honest offline merchant (Charlie) from a Sybil address controlled by Alice (`aliceAlt`)**.
- Even with a 1-payout cap, Alice simply front-runs Charlie with two transactions (`redeemNote` #1 for the note + `redeemNote` #2 for the single slash payout), reclaiming her own bond immediately (bypassing the timelock) and leaving Charlie with `0 ETH` (`shortfall`).
- If slashed collateral is instead **burned** (sent to `0x0`) rather than paid to the claimant, Alice can no longer profit from self-slashing her guarantor — *but honest victims also receive `0 ETH` whenever cheated*, eliminating victim compensation entirely (and a griefing attacker can still burn a guarantor's stake).
- **Fundamental takeaway:** Without binding accounts to real-world Sybil-resistant / legally accountable identities or relying on tamper-resistant hardware (Secure Elements / TEEs), purely software-based pseudonymous offline cash **cannot eliminate double-spending and cannot guarantee victim compensation**.

### 2. Secondary Protocol Weaknesses

Beyond the critical `_handleMultiSpend` exploit, `OfflineCash.sol` exhibits three structural accounting and DoS flaws:

1. **Cross-Borrower Guarantor Bond Double-Counting:** `getEffectiveCoverage(target)` prevents double-counting shared collateral within a single borrower's Depth-2 graph (cycles and diamonds), but does **not** track or encumber a guarantor's ETH across *multiple distinct borrowers*. A single guarantor locking `0.01 ETH` can call `vouch(borrower_i, 0.01 ETH)` for 100 different borrowers, letting all 100 mint notes backed by the same `0.01 ETH` bond.
2. **Single Bond Overlapping Two Adjacent Epochs (2× Collateral Leverage):** `mintedNotesInEpoch[msg.sender][epoch]` resets to `0` at every 7-day epoch boundary, while notes minted in Epoch $e$ remain redeemable throughout the 7-day `CLAIM_WINDOW` that overlaps Epoch $e + 1$. Consequently, one `0.01 ETH` bond simultaneously backs active unredeemed notes in Epoch $e$ and newly minted notes in Epoch $e + 1$.
3. **Identity Tree Slot Exhaustion (Gas-Only DoS):** `registerIdentity` only verifies `getEffectiveCoverage(msg.sender) >= NOTE_VALUE` and `!idCommitExists[idCommit]`, with no per-account epoch cap and no fee burned. A single attacker holding `1 × NOTE_VALUE` of coverage can register 256 distinct `idCommit` leaves and fill the entire Depth-8 Identity Merkle Tree (`MAX_LEAVES = 256`) for gas cost alone, blocking all other forwarders for the entire 7-day epoch.

### 3. Cryptographic Foundation (BN254)

- **Ethereum Foundation Warning (December 6, 2026):** On December 6, 2026, the Ethereum Foundation warned that the **BN254** pairing-friendly elliptic curve should now be treated as **insecure even against classical (non-quantum) attacks**, with concrete security estimated at approximately **~78 bits**.
- **Impact on `zk-offline-cash`:** All three circuits (`mint.circom`, `spend.circom`, `hop.circom`) and all three on-chain verifiers (`MintVerifier`, `SpendVerifier`, `HopVerifier`) are instantiated with Groth16 over BN254. Compromising BN254's discrete logarithm / pairing hardness (or recovering the toxic waste from this prototype's local single-party `pot13` setup) enables an adversary to **forge arbitrary Groth16 proofs** without knowing valid note preimages, mint or redeem unbacked notes, and **drain every ETH locked in `OfflineCash.sol`**.
- **Proving System Implication:** Migrating to Noir / **UltraHonk over BN254** is **not** a valid security fix because it retains the weakened BN254 curve. Any real-world successor must move off BN254 completely — onto a stronger pairing-friendly curve such as **BLS12-381** (where precompiles are available) or a transparent hash-based **STARK** proving system.

### 4. Prior Art & Related Work

- **RLN (Rate Limiting Nullifier, Ethereum Foundation PSE):** The core linear secret-sharing mechanism ($y = a \cdot x + b \pmod R$) that preserves privacy on a single evaluation while algebraically extracting the signer's identity key $b$ upon two distinct evaluations of the same nullifier originates from the **Rate Limiting Nullifier (RLN)** framework developed by the Ethereum Foundation Privacy & Scaling Explorations (PSE) team.
- **Overdraft (Offline Payments Without Trusted Hardware):** Prior work on **Overdraft** demonstrates that in software-only offline payment systems lacking trusted hardware (Secure Elements / TEEs), double-spending cannot be cryptographically prevented offline; instead, double-spend risk can only be bounded through explicit credit exposure limits, local risk policies, and off-chain reputational/identity accountability — not eliminated or converted into guaranteed on-chain compensation.

---

## Real Benchmarks (Prototype Measurements)

All numbers below were measured directly via `npx hardhat run scripts/benchmark.js` on **Node v26.14.0**, **Windows x64 (AMD Ryzen 5 2600, 12 threads)**, **Solidity `0.8.24` (`optimizer: true, runs: 200`)**, using the exact precompiled `.wasm` / `_final.zkey` / `_vkey.json` browser artifacts in [`frontend/public/circuits/`](./frontend/public/circuits/). Proving and verification latencies are averaged over 3 fresh witness runs after BN254 WASM curve initialization.

### Circuit Performance & Artifact Footprint

| Circuit | Non-Linear Constraints | Total R1CS | `fullProve` Avg | Local `verify` Avg | `.wasm` Size | `_final.zkey` Size |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `mint.circom` | 264 | 605 | 246.9 ms | 7.0 ms | 1,793.0 KB | 278.4 KB |
| `spend.circom` | 2,476 | 5,283 | 425.5 ms | 10.1 ms | 2,139.1 KB | 2,382.3 KB |
| `hop.circom` | 2,497 | 5,371 | 418.1 ms | 8.4 ms | 2,139.7 KB | 2,412.2 KB |

### Offline QR / JSON Payload Sizes (Exact PWA Schema)

| Offline Transfer Payload | UTF-8 JSON Size | Animated QR Frames (`450 B/frame`) | Fits Single QR (`<= 2,900 B`) |
| --- | ---: | ---: | :---: |
| Direct 1-Hop Check (`Alice -> Bob`) | **1,092 bytes** | 3 frames | Yes |
| Hop-0 Forwarding Check (`Alice -> Bob`) | **1,143 bytes** | 3 frames | Yes |
| 2-Hop Chain Check (`Bob -> Charlie`) | **2,166 bytes** | 5 frames | Yes *(auto-animated > 800 B for reliable mobile scan)* |

### On-Chain Solidity Gas Costs (Hardhat Local EVM)

| Operation | Gas Used | Notes |
| --- | ---: | --- |
| `depositBond()` | 45,404 | Cold bond deposit |
| `vouch()` | 115,836 | Register new Depth-1 guarantor edge |
| `mintNote()` | 815,696 | Groth16 `MintVerifier` + 8-level `PoseidonT3` Merkle insert + coverage check |
| `registerIdentity()` | 793,056 | Groth16 `MintVerifier` + 8-level `PoseidonT3` Identity Tree insert |
| `redeemNote()` — honest (1-hop) | 340,766 | Groth16 `SpendVerifier` + nullifier record + ETH payout |
| `redeemNote()` — double-spend (Depth-0 slash) | 340,034 | Recovers Alice via `modInv`, zeroes Alice's bond (SSTORE refund), pays claimant |
| `redeemNote()` — triple-spend (Depth 1 → 2 cascade) | 347,112 | Cascades across Eve (Depth 1) + Frank (Depth 2) |
| `redeemChain()` — honest (2-hop) | 655,809 | Verifies both `SpendVerifier` + `HopVerifier` + stores Hop 0 & Hop 1 records |
| `redeemChain()` — Hop-0 fork slash (Alice) | 656,892 | Emits `ChainForkDetected(nullifier, 0, alice)`, slashes Alice, Bob untouched |
| `redeemChain()` — Hop-1 fork cascade (Bob → Eve) | 588,582 | Emits `ChainForkDetected(nullifier, 1, bob)`, slashes Bob + Eve, Alice anonymous |
| `redeemChain()` — Hop-1 fork cascade (Bob → Eve → Frank) | 602,729 | Full Depth 0 → 1 → 2 cascade on Bob's fork, Alice anonymous |

<details>
<summary>Contract Deployment Gas Breakdown</summary>

| Contract | Deploy Gas |
| --- | ---: |
| `PoseidonT3` (`circomlibjs`) | 2,157,126 |
| `MintVerifier` | 368,445 |
| `SpendVerifier` | 411,202 |
| `HopVerifier` | 411,010 |
| `OfflineCash` | 3,983,328 |

</details>

---

## Additional Implementation Limitations & Research Directions

In addition to the critical protocol flaws documented in the Post-Mortem above:

1. **Local Single-Party Trusted Setup (`pot13`):** `scripts/build-circuits.sh` generates Groth16 proving keys from a local Powers of Tau ($2^{13} = 8,192$ constraints) with deterministic development entropy. Toxic waste is not eliminated via an MPC ceremony, meaning anyone with the setup randomness can forge proofs. Combined with the December 6, 2026 BN254 classical-security warning, production systems must abandon BN254 and instead target **BLS12-381** or **STARK-based** proving systems.
2. **Merkle Tree Capacity & Anonymity Set (`DEPTH = 8`):** Each epoch's Note Tree and Identity Tree hold at most $2^8 = 256$ leaves. This keeps browser WASM proving around ~415 ms and `zkey` downloads under 2.5 MB, but severely caps both epoch throughput and anonymity sets.
3. **Fixed Denomination & 2-Hop Ceiling:** Every note has a fixed `NOTE_VALUE` configured at deployment (`0.01 ETH` on localhost, `0.001 ETH` on Base Sepolia) without split/change outputs, and offline forwarding is bounded to 2 hops (`Alice -> Bob -> Charlie`).
4. **Unbounded Forwarding Volume per `idCommit`:** `registerIdentity` checks `getEffectiveCoverage(msg.sender) >= NOTE_VALUE` once at registration without capping how many distinct notes Bob can forward under that `idCommit` during an epoch.
5. **Pre-Offline Root Sync & Local Device Clock Reliance:** Senders must sync epoch leaves before going offline to build Merkle witnesses, and recipients must sync valid `root` / `idRoot` snapshots and epoch parameters locally. While the PWA frontend now persists accepted checks in `localStorage`, validates epoch expiry offline, and checks incoming checks against a local `nullifier` database, offline expiry checks inherently rely on the device's local clock (`Date.now()`), and the local nullifier database only catches double-spends presented to the *same* merchant device.
6. **Direct Settlement Linkability & Expired Note Custody:** Recipients currently submit `redeemNote` / `redeemChain` from an EOA (requiring gas unless routed through a relayer), and ETH backing notes that go completely unredeemed past `epochExpiresAt` remains locked in the contract without an issuer reclaim path.

### Open Research Directions (If Re-Architected From Scratch)

- **Burn-on-Slash + Real-World Identity or Hardware-Backed Security:** Investigate designs that burn slashed collateral instead of paying arbitrary claimants (removing self-slashing profit), paired with either Sybil-resistant identity/credit lines (as in Overdraft) or Secure Element / hardware-enforced spend counters.
- **Post-BN254 Proving Architecture:** Replace BN254 Groth16 circuits entirely with **BLS12-381** circuits or hash-based **STARK** proving systems (eliminating both BN254 ~78-bit classical risk and trusted-setup ceremonies).
- **Strict Global Collateral Accounting:** Encumber guarantor bonds per-borrower across overlapping epochs and bind `idCommit` issuance to explicit collateral slots and per-account limits.
- **Scalable Trees, Variable Denominations & Relayers:** Deeper Merkle trees (`DEPTH = 16/20`), UTXO change notes, gasless meta-transaction relayers, and Web NFC / BLE transport.

---

## Quick Start

### Prerequisites

- **Node.js >= 20** and **npm**
- **Circom is NOT required** to run the frontend PWA, `test/SelfDoubleSpendPoC.test.js`, or `scripts/benchmark.js` — precompiled `.wasm`, `_final.zkey`, `_vkey.json`, and `snarkjs.min.js` are tracked in `frontend/public/`.
- *(Only needed if modifying `.circom` files or running `test/OfflineCash.test.js` on a fresh clone where `build/` has not been generated yet)*: install [Circom 2.x](https://docs.circom.io/getting-started/installation/) and run `npm run build:circuits`.

### 1. Install Dependencies

```bash
npm install
npm --prefix frontend install
```

### 2. Run the 16 End-to-End Tests (15 Protocol Tests + 1 Exploit PoC)

If you cloned a fresh copy without `build/`, compile the circuits once first (`npm run build:circuits`), then run Hardhat tests:

```bash
npx hardhat test
```

- [`test/OfflineCash.test.js`](./test/OfflineCash.test.js) (15 tests): Poseidon parity across Solidity/`circomlibjs`/`poseidon-lite`, anonymous 1-hop redemption, forged-root rejection, replay rejection, double-spend recovery & slashing, WoT coverage limits, cycle/diamond protection, triple-spend Depth 0 → 1 → 2 cascade slashing, anonymous 2-hop chains, Hop-0 vs Hop-1 fork attribution, 14-day bond withdrawal and vouch reduction timelocks, epoch expiration, and cross-epoch forwarding rejection.
- [`test/SelfDoubleSpendPoC.test.js`](./test/SelfDoubleSpendPoC.test.js) (1 test): Reproduces the critical `_handleMultiSpend` self-double-spend exploit in which Alice bypasses the 14-day timelock, drains Eve's entire `0.05 ETH` guarantor bond to a second address (`0.07 ETH` total), and leaves honest merchant Charlie with `0 ETH` (`shortfall = 0.01 ETH`).

### 3. Reproduce Real Benchmarks

Works out of the box using the tracked artifacts in `frontend/public/circuits/` (and reads `.r1cs` constraint breakdowns automatically when `build/` is present):

```bash
npx hardhat run scripts/benchmark.js
```

### 4. Run Local Full-Stack Sandbox

Open two terminals:

```bash
# Terminal 1 — Start local Hardhat EVM node
npm run node

# Terminal 2 — Deploy PoseidonT3, Verifiers & OfflineCash to localhost and launch PWA
npm run deploy:local
npm run frontend:dev
```

Open `http://127.0.0.1:5173`. Localhost mode exposes Hardhat's **public deterministic test accounts (#0–#5)** for one-click simulation of Alice, Bob, Charlie, Dave, Eve, and Frank.

### 5. Deploy to Base Sepolia Testnet

Create a `.env` file in the repository root (ignored by git):

```env
DEPLOYER_PRIVATE_KEY=0xYOUR_BASE_SEPOLIA_TESTNET_PRIVATE_KEY
BASE_SEPOLIA_RPC_URL=https://sepolia.base.org
```

Deploy all 5 contracts (`NOTE_VALUE = 0.001 ETH` on Base Sepolia) and automatically merge addresses into `frontend/src/contracts.json`:

```bash
npm run deploy:base-sepolia
```

### 6. Test True Airplane Mode (Offline PWA)

```bash
npm run frontend:build
npm --prefix frontend run preview
```

1. Open the preview app (`http://127.0.0.1:4173`), deposit a bond, mint a note (and optionally register Bob's forwarder ID), and click **Sync Merkle Trees** / **Sync Merkle Root Cache (Online)** (which caches valid roots and epoch expiration parameters).
2. Click **Warm Up Cache** to pin `snarkjs.min.js` and all 9 circuit artifacts (~11.4 MB) into Cache Storage and RAM.
3. Enable **Airplane Mode** (or Chrome DevTools → Network → **Offline**).
4. Generate a challenge QR, sign a direct or 2-hop proof in WASM, scan the static or animated `ZKC` QR code, and verify locally with **zero network requests**. Valid checks are persisted in `localStorage` (surviving offline browser reloads), validated against cached epoch expiry using the local device clock, and checked against the local `nullifier` database to reject replays and flag on-the-spot double-spend attempts.
5. Reconnect online to settle saved checks via `redeemNote` or `redeemChain`.

---

## License

MIT — see [LICENSE](./LICENSE).
