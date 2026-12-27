# zk-offline-cash

**Anonymous 2-hop Chaumian offline cash on Ethereum with cryptographic double-spend attribution, cascading Web of Trust slashing, and epoch-scoped anti-frontrunning timelocks.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Solidity](https://img.shields.io/badge/Solidity-0.8.24-363636.svg)](./contracts/OfflineCash.sol)
[![Circom](https://img.shields.io/badge/Circom-2.x%20Groth16%20BN254-6c5ce7.svg)](./circuits)
[![Tests](https://img.shields.io/badge/Hardhat%20Tests-15%2F15%20Passing-2ecc71.svg)](./test/OfflineCash.test.js)

`zk-offline-cash` is a working zero-knowledge protocol prototype and offline-first Progressive Web App (PWA) that enables peer-to-peer ETH transfers **without internet connectivity** over static or animated QR codes. Honest payers and intermediate forwarders remain **cryptographically anonymous on-chain**; if anyone double-spends or double-forwards offline, linear secret sharing over the BN254 scalar field algebraically recovers the exact cheater's Ethereum address on-chain and slashes their collateral — cascading up to 2 hops through their Web of Trust guarantors.

> **New here?** Read the plain-English walkthrough & step-by-step demo guide in [**`docs/HOW_IT_WORKS.md`**](./docs/HOW_IT_WORKS.md) (or click **? Demo Guide** inside the web app), and see [**`docs/GRANT_PITCH.md`**](./docs/GRANT_PITCH.md) for the research & 12-week roadmap summary.

---

## Tech Stack

| Layer | Implementation |
| --- | --- |
| **ZK Circuits** | Circom 2.x (`mint.circom`, `spend.circom`, `hop.circom`), Groth16 over BN254 |
| **Hash & Trees** | Poseidon (`PoseidonT3` bytecode on-chain, `circomlibjs` & `poseidon-lite` off-chain), per-epoch Depth-8 Incremental Merkle Trees |
| **Smart Contracts** | Solidity `0.8.24` (`OfflineCash.sol` + `MintVerifier`, `SpendVerifier`, `HopVerifier`), Hardhat, Base Sepolia ready |
| **Offline Client** | React 19 + Vite + Workbox PWA, in-browser `snarkjs` WASM proving/verification, animated multi-frame QR (`ZKC`) & camera scanner |

---

## End-to-End Protocol Lifecycle

```mermaid
flowchart LR
    subgraph Online_Setup["1. Online Preparation (Epoch e)"]
        A1["Alice: depositBond() + mintNote(C, pi_mint)"]
        B1["Bob: depositBond() / WoT vouch + registerIdentity(idCommit, pi_id)"]
        S1["Clients sync epoch Merkle leaves & valid roots locally"]
        A1 --> S1
        B1 --> S1
    end

    subgraph Offline_Hop0["2. Hop 0 — Offline QR (Airplane Mode)"]
        B2["Bob creates one-time hopCommit = Poseidon(hopSalt, a1, b1) + nonce0"]
        A2["Alice computes x0, y0 = a*x0 + b and proves spend.circom in WASM"]
        B3["Bob verifies pi_hop0 offline against cached note root (0 RPC)"]
        B2 --> A2 --> B3
    end

    subgraph Offline_Hop1["3. Hop 1 — Offline Animated QR (Airplane Mode)"]
        C1["Charlie generates challenge (recipient, nonce1)"]
        B4["Bob computes x1, y1 = a1*x1 + b1 and proves hop.circom in WASM"]
        C2["Charlie scans 5-frame ZKC QR and verifies pi_hop0 + pi_hop1 offline"]
        C1 --> B4 --> C2
    end

    subgraph Online_Settle["4. Online Settlement & Fork Attribution"]
        R1["Charlie submits redeemChain(h0, h1) before epochExpiresAt(e)"]
        OK["Honest: pays NOTE_VALUE to Charlie; Alice & Bob stay anonymous"]
        F0["Hop-0 Fork: recovers Alice from (x0, y0) pair -> ChainForkDetected(0, Alice) -> slashes Alice"]
        F1["Hop-1 Fork: recovers Bob from (x1, y1) pair -> ChainForkDetected(1, Bob) -> cascades Bob -> Eve -> Frank; Alice stays anonymous"]
        R1 -->|First spend| OK
        R1 -->|Alice cheated| F0
        R1 -->|Bob double-forwarded| F1
    end

    Online_Setup --> Offline_Hop0 --> Offline_Hop1 --> Online_Settle
```

---

## Protocol Math & Cryptographic Design

## Protocol Math & Cryptographic Design

### 1. Field Equations (BN254 Scalar Field)

All arithmetic inside the circuits and on-chain recovery operates modulo the BN254 scalar field order:

```math
R = 21888242871839275222246405745257275088548364400416034343698204186575808495617
```

- **Note Commitment (`mintNote`):** Alice samples secret randomness $`s, a \leftarrow \mathbb{F}_R^*`$, encodes her Ethereum address as $`b = \text{uint160}(\text{address}_{\text{Alice}}) \in \mathbb{F}_R`$, and inserts leaf $C$ into the current epoch's Note Merkle Tree: $`C = \text{Poseidon}_3(s, a, b)`$
- **Deterministic Nullifier:** $`\text{nullifier} = \text{Poseidon}_2(s, C)`$
- **Direct 1-Hop Spend Challenge & Chaumian Linear Equation (`redeemNote`):** Given a recipient address and fresh `nonce`:

  ```math
  x = \text{keccak256}(\text{abi.encodePacked}(\text{recipient}, \text{nonce})) \bmod R, \qquad y = a \cdot x + b \pmod{R}
  ```

  A single honest redemption reveals only one point $(x, y)$ on the secret line $L(X) = aX + b$. Because $a$ is uniform in $`\mathbb{F}_R^*`$, $(x, y)$ is information-theoretically independent of Alice's identity $b$.
- **Algebraic Cheater Recovery on Double-Spend (`_recoverCheater`):** If the same nullifier is redeemed with two distinct challenges $`(x_1, y_1)`$ and $`(x_2, y_2)`$ where $`x_1 \neq x_2`$, `OfflineCash.sol` solves the two-point linear system over $`\mathbb{F}_R`$ using Fermat's Little Theorem ($`(x_2 - x_1)^{-1} \equiv (x_2 - x_1)^{R - 2} \pmod{R}`$):

  ```math
  \begin{gathered}
  a = (y_2 - y_1) \cdot (x_2 - x_1)^{-1} \bmod R, \qquad b = (y_1 - a \cdot x_1) \bmod R \\
  \text{cheater} = \text{address}(\text{uint160}(b))
  \end{gathered}
  ```

- **2-Hop Anonymous Chaining (`redeemChain`):**
  1. Forwarder Bob registers an identity leaf in the same epoch's Identity Merkle Tree (reusing `mint.circom` / `MintVerifier`):

     ```math
     \text{idCommit} = \text{Poseidon}_3(\text{idSecret}, \text{idSalt}, b_1), \qquad b_1 = \text{uint160}(\text{address}_{\text{Bob}})
     ```

  2. To receive a forwardable Hop-0 check offline, Bob samples ephemeral secrets $`(\text{hopSalt}, a_1)`$ and hands Alice a one-time commitment and nonce: $`\text{hopCommit} = \text{Poseidon}_3(\text{hopSalt}, a_1, b_1)`$
  3. **Hop 0 (`spend.circom`):** Alice evaluates her line on a domain-separated challenge bound to `hopCommit`:

     ```math
     x_0 = \text{keccak256}(\text{abi.encodePacked}(\text{"HOP0"}, \text{hopCommit}, \text{nonce}_0)) \bmod R, \qquad y_0 = a \cdot x_0 + b \pmod{R}
     ```

  4. **Hop 1 (`hop.circom`):** When forwarding to Charlie (`(recipient, nonce1)`), Bob proves `idCommit` inclusion in `idRoot`, consistency of `hopCommit` with the same $`b_1`$, and evaluates his one-time line:

     ```math
     x_1 = \text{keccak256}(\text{abi.encodePacked}(\text{recipient}, \text{nonce}_1)) \bmod R, \qquad y_1 = a_1 \cdot x_1 + b_1 \pmod{R}
     ```

### 2. ZK Circuit Summary

| Circuit | Verifier Contract | Private Inputs | Public Inputs | Non-Linear Constraints | Linear Constraints | Total R1CS | QAP Domain |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: |
| [`circuits/mint.circom`](./circuits/mint.circom) | `MintVerifier` *(shared by `mintNote` & `registerIdentity`)* | `s`, `a` (2) | `b`, `C` (2) | **264** | 341 | 605 | $2^{10}$ (1,024) |
| [`circuits/spend.circom`](./circuits/spend.circom) | `SpendVerifier` *(1-hop spend & Hop 0)* | `s`, `a`, `b`, `pathElements[8]`, `pathIndices[8]` (19) | `root`, `nullifier`, `x`, `y` (4) | **2,476** | 2,807 | 5,283 | $2^{13}$ (8,192) |
| [`circuits/hop.circom`](./circuits/hop.circom) | `HopVerifier` *(Hop 1 anonymous forwarding)* | `idSecret`, `idSalt`, `b1`, `idPathElements[8]`, `idPathIndices[8]`, `hopSalt`, `a1` (21) | `idRoot`, `hopCommit`, `x1`, `y1` (4) | **2,497** | 2,874 | 5,371 | $2^{13}$ (8,192) |

### 3. Hop 0 / Hop 1 Targeted Fork Attribution (`ChainForkDetected`)

When Charlie calls `redeemChain(h0, h1)`, `OfflineCash.sol` verifies both Groth16 proofs (`SpendVerifier` + `HopVerifier`) and classifies the state of `firstSpend[nullifier]` and `firstHop1[nullifier][hopCommit]`:

1. **Honest First Settlement**: Neither record exists. Contract stores `firstSpend[nullifier] = (x0, y0)` and `firstHop1[nullifier][hopCommit] = (x1, y1)`, transfers `NOTE_VALUE` to Charlie, and emits `ChainRedeemed`. Neither Alice nor Bob appears in transaction calldata or event logs.
2. **Fork at Hop 0 (`ChainForkDetected(nullifier, 0, alice)`)**: `firstSpend[nullifier]` already exists, while `firstHop1[nullifier][hopCommit]` does not — meaning Alice spent the same note directly or to another forwarder. The contract interpolates `(firstSpend.x, firstSpend.y)` and `(x0, y0)` to recover **Alice**, slashes Alice's collateral/WoT, pays Charlie, and leaves **Bob's bond completely intact**.
3. **Fork at Hop 1 (`ChainForkDetected(nullifier, 1, bob)`)**: `firstHop1[nullifier][hopCommit]` already exists — meaning Alice honestly issued Hop 0 to Bob, and Bob double-forwarded it to two distinct recipients/nonces. The contract interpolates `(firstHop1.x, firstHop1.y)` and `(x1, y1)` to recover **Bob**, cascades slashing through Bob's bond and Bob's guarantors, pays the victim, and keeps **Alice completely anonymous and unslashed**.
4. **Replay Protection**: Re-submitting an identical `(nullifier, x)` or `(nullifier, hopCommit, x1)` reverts with `"Replay detected"`.

### 4. Cascading Web of Trust (Depth 0 → 1 → 2) with Cycle & Diamond Protection

Users can mint notes backed not only by their own ETH bond, but by community vouches forming a directed trust graph (`vouchLimit[guarantor][borrower]`, max `MAX_GUARANTORS = 8` direct guarantors per account):

- **Minting Invariant**: `getEffectiveCoverage(msg.sender) >= (mintedNotesInEpoch[msg.sender][epoch] + 1) * NOTE_VALUE`.
- **Cycle & Diamond Protection**: `getEffectiveCoverage(target)` traverses Depth 0 (self), Depth 1 (direct guarantors), and Depth 2 (guarantors of guarantors), tracking each visited address's remaining available bond inside `CoverageState` (up to $1 + 8 + 64 = 73$ tracked accounts). Mutual vouch loops (`Eve <-> Frank`) and diamond paths (`Alice <- {Eve, Bob} <- Frank`) never double-count the same underlying ETH collateral.
- **Deterministic Slashing Order (`_slashCascade`)**:
  - **Depth 0**: Slashes `bonds[cheater]` first.
  - **Depth 1**: For remaining shortfall, slashes direct guarantor `g1` up to `min(rem, vouchLimit[g1][cheater], bonds[g1])`.
  - **Depth 2**: If `g1`'s edge `vouchLimit[g1][cheater]` still has capacity after exhausting `bonds[g1]`, cascades into `g2 ∈ guarantorsOf[g1]` (skipping `cheater` and `g1`) up to `min(rem, edge1Left, vouchLimit[g2][g1], bonds[g2])`, decrementing both `vouchLimit[g2][g1]` and `vouchLimit[g1][cheater]`.
  - Every step emits `CascadeSlashStep(nullifier, slashedAccount, depth, amount)` followed by `DoubleSpendSlashed(nullifier, cheater, recipient, paidAmount, shortfall)`.

### 5. Epochs & 14-Day Asymmetric Timelocks

To prevent colluding cheaters or guarantors from front-running redemptions by withdrawing bonds or revoking vouches before offline victims reconnect:

- **Epoch Schedule**: `EPOCH_DURATION = 7 days`, `CLAIM_WINDOW = 7 days`, `WITHDRAW_DELAY = EPOCH_DURATION + CLAIM_WINDOW = 14 days`. Each epoch opens fresh Note and Identity Merkle trees (`noteTrees[epoch]`, `idTrees[epoch]`) whose roots expire at `deployTime + (epoch + 1) * 7d + 7d`.
- **Cross-Epoch Chain Guard**: `redeemChain` enforces `rootEpoch[h0.root] == idRootEpoch[h1.idRoot]` (`"Epoch mismatch"`), preventing a forwarder from reusing an older-epoch `idCommit` whose withdrawal timelock matures before a newer-epoch note expires.
- **Asymmetric Timelock Semantics**:
  - **Increases** (`depositBond`, `vouch` upward) take effect **immediately**.
  - **Decreases** (`requestWithdrawBond`, `requestVouchReduction`) **immediately reduce** `getAvailableBond` / `getAvailableVouch` (blocking new mints or ID registrations), while `_slashCascade` **always slashes from the full `bonds[...]` and full `vouchLimit[...]`** throughout the 14-day delay. Upon maturity, `executeWithdrawBond()` pays `min(requested, remainingBond)` (0 ETH if fully slashed).

---

## Real Benchmarks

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
| `redeemNote()` — double-spend (Depth-0 slash) | 340,034 | Recovers Alice via `modInv`, zeroes Alice's bond (SSTORE refund), pays victim |
| `redeemNote()` — triple-spend (Depth 1 → 2 cascade) | 347,112 | Cascades across Eve (Depth 1) + Frank (Depth 2) with zero shortfall |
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

## Security Model & Honest Limitations

This repository is a research and hackathon prototype. It is **not audited** and **must not be used with mainnet funds**. Below are the concrete cryptographic and economic limitations of the current v0.6 implementation:

1. **Local Single-Party Trusted Setup (`pot13`)**: `scripts/build-circuits.sh` generates Groth16 proving keys from a local Powers of Tau (`2^13 = 8,192` constraints) with deterministic development entropy. Toxic waste is not eliminated via an MPC ceremony, meaning anyone with the setup randomness could forge Groth16 proofs. Production deployment requires a public multi-party ceremony (e.g., PSE Perpetual Powers of Tau + Phase 2) or migration to a transparent/universal proving system (e.g., Noir/UltraHonk).
2. **Merkle Tree Capacity & Anonymity Set (`DEPTH = 8`)**: Each epoch's Note Tree and Identity Tree hold at most $2^8 = 256$ leaves. This keeps browser WASM proving around ~415 ms and `zkey` downloads under 2.5 MB, but caps both epoch throughput and the maximum anonymity set per epoch.
3. **Fixed Denomination & 2-Hop Ceiling**: Every note has a fixed `NOTE_VALUE` configured at deployment (`0.01 ETH` on localhost, `0.001 ETH` on Base Sepolia) without split/change outputs, and offline forwarding is bounded to 2 hops (`Alice -> Bob -> Charlie`).
4. **Unbounded Forwarding Volume per `idCommit`**: While `mintNote` enforces `getEffectiveCoverage(msg.sender) >= (mintedNotesInEpoch + 1) * NOTE_VALUE`, `registerIdentity` currently checks `getEffectiveCoverage(msg.sender) >= NOTE_VALUE` once at registration without capping how many distinct notes Bob can forward under that `idCommit` during an epoch. A malicious forwarder with `1 × NOTE_VALUE` coverage who receives and double-forwards $k > 1$ separate notes can create a slashing shortfall (`shortfall > 0`). Closing this via collateral-bounded forwarding slots is Milestone 1 on the roadmap.
5. **Pre-Offline Root Synchronization & Ex-Post Deterrence**: Offline transfers do not prevent double-spending in real time — they guarantee *ex-post* cryptographic attribution and economic slashing once checks reach the chain. Senders must sync epoch leaves before going offline to build Merkle witnesses, and recipients must cache valid `root` / `idRoot` snapshots and verify epoch expiry windows locally before accepting offline checks.
6. **Direct Settlement Linkability & Expired Note Custody**: Recipients currently submit `redeemNote` / `redeemChain` from an EOA (requiring gas unless routed through a relayer), and ETH backing notes that go completely unredeemed past `epochExpiresAt` remains locked in the contract without an issuer reclaim path.

---

## Quick Start

### Prerequisites

- **Node.js >= 20** and **npm**
- **Circom is NOT required** to run the frontend PWA or `scripts/benchmark.js` — precompiled `.wasm`, `_final.zkey`, `_vkey.json`, and `snarkjs.min.js` are tracked in `frontend/public/`.
- *(Only needed if modifying `.circom` files or running `npx hardhat test` on a fresh clone where `build/` has not been generated yet)*: install [Circom 2.x](https://docs.circom.io/getting-started/installation/) and run `npm run build:circuits`.

### 1. Install Dependencies

```bash
npm install
npm --prefix frontend install
```

### 2. Run the 15 End-to-End Integration Tests

If you cloned a fresh copy without `build/`, compile the circuits once first (`npm run build:circuits`), then run Hardhat tests:

```bash
npx hardhat test
```

The test suite (`test/OfflineCash.test.js`) verifies all 15 protocol scenarios: Poseidon parity across Solidity/`circomlibjs`/`poseidon-lite`, anonymous 1-hop redemption, forged-root rejection, replay rejection, double-spend recovery & slashing, WoT coverage limits, cycle/diamond protection, triple-spend Depth 0 → 1 → 2 cascade slashing, anonymous 2-hop chains, Hop-0 vs Hop-1 fork attribution, 14-day bond withdrawal and vouch reduction anti-frontrunning timelocks, epoch expiration, and cross-epoch forwarding rejection.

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

1. Open the preview app (`http://127.0.0.1:4173`), deposit bond, mint a note (and optionally register Bob's forwarder ID), and click **Sync Merkle Trees**.
2. Click **Warm up offline cache** to cache `snarkjs.min.js` and all 9 circuit artifacts (~11.4 MB) into Cache Storage and RAM.
3. Enable **Airplane Mode** (or Chrome DevTools → Network → **Offline**).
4. Generate a challenge QR, sign a direct or 2-hop proof in WASM, scan the static or animated `ZKC` QR code, and verify the Groth16 proof(s) locally with **zero network requests**.
5. Reconnect online to settle `redeemNote` or `redeemChain` on-chain.

---

## Roadmap

- [ ] **Collateral-Bounded Forwarder Slots**: Enforce per-epoch forwarding caps tied to Bob's effective coverage so a single `idCommit` cannot over-leverage slashable collateral across multiple notes.
- [ ] **Scalable Merkle Depth (`DEPTH = 16 / 20`)**: Expand epoch capacity from 256 to 65,536–1,048,576 leaves with gas-optimized on-chain Poseidon2 / batched root checkpoints.
- [ ] **Variable Denominations & UTXO Change Notes**: Support arbitrary offline payment amounts via in-circuit value conservation and encrypted change commitments.
- [ ] **Gasless Meta-Transaction Relayer**: EIP-712 / ERC-4337 relayer network with fee-deducted settlement so zero-ETH recipients can redeem checks without revealing a funded EOA.
- [ ] **Production Proving System**: Replace local `pot13` setup via a public multi-party Groth16 ceremony or migrate to **Noir / UltraHonk** (and evaluate recursive folding for constant-size $k$-hop chains).
- [ ] **Web NFC & BLE Transport**: Add tap-to-pay offline handshakes alongside static and animated QR codes for sub-second mobile transfers.

---

## License

MIT — see [LICENSE](./LICENSE).
