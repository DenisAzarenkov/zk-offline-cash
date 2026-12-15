# zk-offline-cash — Grant Proposal & Technical Pitch

> **Target Programs:** Ethereum Foundation PSE Research & Development Grants · Base Builder Grants · ETHGlobal Microgrants  
> **Category:** Applied Zero-Knowledge Cryptography / Offline Ethereum Payments / Public Goods  
> **License:** MIT (100% open-source circuits, contracts, tests, and PWA)

---

## 1. Problem Statement

Ethereum and L2 rollups like Base have driven online settlement costs below a cent, yet crypto still fails in the world's largest everyday payment domain: **environments with unreliable, expensive, censored, or completely absent internet connectivity**. Disaster zones, rural markets, underground transit, crowded festivals, and cross-border regions under network shutdowns still revert to physical cash.

Existing attempts to build offline digital cash collide with a hard trilemma:

1. **Trusted Hardware / Secure Enclaves (TEEs, SIM applets):** Require proprietary vendor hardware and break Ethereum's permissionless security model if a single enclave key is extracted.
2. **Custodial Chaumian E-Cash (Cashu, Fedimint):** Rely on centralized or federated mints that hold user custody and typically require online mint checks upon re-spending, preventing trustless multi-hop offline circulation.
3. **Standard L2 Rollups / State Channels:** Require live RPC access or pre-established bilateral channels with the specific counterparty before paying.

Ethereum needs a **permissionless, non-custodial, hardware-free offline cash primitive** where any smartphone browser can transfer value face-to-face over QR codes — preserving privacy for honest users while guaranteeing cryptographic accountability and financial compensation against offline double-spenders.

---

## 2. Novel Mechanism

`zk-offline-cash` combines classic Chaumian algebraic double-spend detection with Groth16 zero-knowledge proofs, 2-hop anonymous forwarding, a cycle-safe Web of Trust collateral graph, and epoch-scoped anti-frontrunning timelocks:

1. **Anonymous 2-Hop Offline Chaining with Targeted Fork Attribution (`Alice → Bob → Charlie`):**
   - When minting a note, Alice commits $C = \text{Poseidon}_3(s, a, b)$ into an epoch Note Merkle Tree, hiding her address $b = \text{uint160}(\text{address}_{\text{Alice}})$ behind a random slope $a \in \mathbb{F}_R^*$.
   - Forwarder Bob registers an anonymous identity $\text{idCommit} = \text{Poseidon}_3(\text{idSecret}, \text{idSalt}, b_1)$ into the same epoch's Identity Merkle Tree. To receive a forwardable check offline, Bob creates a fresh one-time commitment $\text{hopCommit} = \text{Poseidon}_3(\text{hopSalt}, a_1, b_1)$.
   - **Hop 0 (`spend.circom`):** Alice proves Merkle inclusion of $C$, outputs deterministic $\text{nullifier} = \text{Poseidon}_2(s, C)$, and evaluates $y_0 = a \cdot x_0 + b \pmod R$ on domain-separated challenge $x_0 = \text{keccak256}(\texttt{"HOP0"}, \text{hopCommit}, \text{nonce}_0) \bmod R$.
   - **Hop 1 (`hop.circom`):** Bob proves inclusion of $\text{idCommit}$ in `idRoot`, consistency of `hopCommit` with $b_1$, and evaluates $y_1 = a_1 \cdot x_1 + b_1 \pmod R$ on Charlie's challenge $x_1 = \text{keccak256}(\text{recipient}, \text{nonce}_1) \bmod R$.
   - **Targeted Fork Slashing:** On honest `redeemChain(h0, h1)`, neither Alice nor Bob appears in calldata or logs. If **Alice** double-spends (Hop-0 fork), two $(x_0, y_0)$ points recover Alice via BN254 modular inversion and slash Alice — **Bob's bond stays untouched**. If **Bob** double-forwards (Hop-1 fork), two $(x_1, y_1)$ points recover Bob and slash Bob — **Alice stays completely anonymous and unslashed**.

2. **Cascading Web of Trust Collateral (Depth 0 → 1 → 2) with Cycle/Diamond Protection:**
   - Users without large personal capital can mint notes backed by community vouches (`vouchLimit[guarantor][borrower]`, capped at 8 direct guarantors per user).
   - `getEffectiveCoverage` tracks each visited node's remaining available bond across up to $1 + 8 + 64 = 73$ accounts so mutual vouch cycles (`Eve <-> Frank`) and diamond graphs can never double-count collateral.
   - Upon double-spend, `_slashCascade` drains Depth 0 (cheater), then Depth 1 (direct guarantors), then Depth 2 (guarantors of guarantors), compensating victims automatically on-chain.

3. **Epoch-Scoped Trees & 14-Day Asymmetric Anti-Frontrunning Timelocks:**
   - Note and Identity Merkle trees rotate on 7-day epochs (`EPOCH_DURATION = 7d`, `CLAIM_WINDOW = 7d`), with `redeemChain` enforcing strict epoch equality (`rootEpoch == idRootEpoch`).
   - Bond withdrawals (`requestWithdrawBond`) and vouch reductions (`requestVouchReduction`) **immediately reduce** available minting capacity while keeping **100% of full bond and vouch limits slashable** for 14 days — eliminating withdrawal/revocation front-running while victims are offline.

---

## 3. Working Prototype Proof

This is not a whitepaper — the complete end-to-end system is already built, tested, benchmarked, and runnable in Airplane Mode today:

- **Full Smart Contract & Circuit Stack:** 3 Circom 2.x circuits (`mint`, `spend`, `hop`), 3 Groth16 verifiers, `PoseidonT3`, and `OfflineCash.sol` (838 LOC, Solidity `0.8.24`) with Base Sepolia deployment scripts.
- **15/15 Passing Integration Tests (`npx hardhat test`):** Covers bit-for-bit Poseidon parity across Solidity/`circomlibjs`/`poseidon-lite`, anonymous 1-hop & 2-hop redemptions, forged-root and replay rejection, Depth 0→1→2 cascade slashing, cycle/diamond protection, Hop-0 vs Hop-1 fork attribution, bond & vouch timelock anti-frontrunning, epoch expiry, and cross-epoch rejection.
- **Verified Real Benchmarks (`npx hardhat run scripts/benchmark.js`):**

| Metric | Measured Value |
| --- | --- |
| Circuit Non-Linear Constraints | `mint`: **264** · `spend`: **2,476** · `hop`: **2,497** (all fit in `pot13`) |
| `snarkjs` WASM Proving / Local Verify (3-run avg) | `mint`: **246.9 ms / 7.0 ms** · `spend`: **425.5 ms / 10.1 ms** · `hop`: **418.1 ms / 8.4 ms** |
| Offline JSON / Animated QR Payload (`450 B/frame`) | Direct check: **1,092 B** (3 frames) · 2-hop chain: **2,166 B** (5 frames) |
| On-Chain Gas (`OfflineCash.sol`, Hardhat EVM) | `mintNote`: **815,696** · `registerIdentity`: **793,056** · `redeemNote` (honest / slash): **340,766 / 340,034** · `redeemChain` (honest / Hop-1 cascade): **655,809 / 588,582–602,729** |

- **True Airplane Mode PWA:** React 19 + Vite + Workbox caches `snarkjs.min.js` and all 9 circuit artifacts (**11.36 MB** total) in Cache Storage + RAM, enabling full offline WASM proving, animated `ZKC` QR display/scanning, and local Groth16 verification with **0 RPC requests**.

---

## 4. 12-Week Grant Milestones (Closing Known Limitations)

The grant directly funds engineering work to close every limitation documented in our Security Model and bring `zk-offline-cash` to a public testnet release on Base Sepolia:

### Milestone 1 (Weeks 1–4): Economic Hardening & Formal Invariants
- **Forwarder Slot Bounds:** Bind Hop-1 forwarding volume to Bob's slashable effective coverage (preventing a single `idCommit` with `1 × NOTE_VALUE` bond from double-forwarding $k > 1$ distinct notes in the same epoch).
- **Expired Note Reclaim:** Add a privacy-preserving or epoch-grace recovery mechanism so unspent expired notes are not permanently stranded in custody.
- **Invariant Testing:** Add a Foundry fuzz & stateful invariant suite asserting collateral conservation, cycle/diamond bounds, and timelock slashing monotonicity.
- *Deliverables:* Updated circuits/contracts, Foundry invariant suite, threat-model spec.

### Milestone 2 (Weeks 5–8): Scalability, Variable Amounts & Gasless Settlement
- **Tree Scaling (`DEPTH = 16/20`):** Expand epoch anonymity sets from 256 to 65K–1M notes/identities and optimize on-chain Merkle insertion gas (evaluating Poseidon2 / batched root checkpoints).
- **Variable Denominations & Change Notes:** Extend the spend circuit with value conservation and UTXO change outputs so offline payments are no longer restricted to fixed `NOTE_VALUE` bills.
- **Gasless Relayer (EIP-712 / ERC-4337):** Implement a permissionless fee-deducted relayer so zero-ETH recipients can settle `redeemNote` and `redeemChain` without linking a funded EOA.
- *Deliverables:* Deployed Base Sepolia v1 testnet + open-source relayer service + updated benchmarks.

### Milestone 3 (Weeks 9–12): Production Proving System & Mobile UX
- **Eliminate Local Trusted Setup (`pot13`):** Either migrate circuits to **Noir + UltraHonk** (no circuit-specific trusted setup, faster mobile proving, path to recursive $k$-hop chains) or complete a public PSE Perpetual Powers of Tau + multi-party Phase 2 ceremony.
- **Web NFC & Compact Binary Payloads:** Compress QR payloads from decimal JSON (~1.1–2.2 KB) to compact binary/CBOR + Base45 (fitting 2-hop chains in 1–2 QR frames) and add Web NFC tap-to-pay for Android Chrome PWA.
- **Public Pilot & Audit Prep:** Publish complete documentation, reproducible benchmark harness, and audit-ready specification for external review.
- *Deliverables:* Production-candidate v1.0 release, live Base Sepolia PWA pilot, public research writeup.

---

## 5. Ecosystem Impact

- **For Ethereum Foundation PSE:** Provides a clean, open-source applied ZK reference combining Chaumian identity-revealing linear secret sharing, Merkle-tree anonymity pools, and multi-hop fork attribution — directly reusable by privacy wallets, community currencies, and disaster-resilient payment tools.
- **For Base:** Showcases sub-cent L2 settlement (~340k–656k gas on Base) unlocking real-world physical retail and emerging-market P2P cash UX with zero custom hardware.
- **For Open-Source Builders:** Ships precompiled browser ZK artifacts, reproducible benchmarks (`scripts/benchmark.js`), and a 15-test reference implementation under the permissive **MIT License**.
