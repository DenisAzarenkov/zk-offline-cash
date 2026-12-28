# How zk-offline-cash Works (Plain-English Guide & Post-Mortem)

> [!CAUTION]
> **Research Prototype & Economic Post-Mortem.** This repository is an unaudited educational/testnet prototype containing a documented critical economic exploit ([`test/SelfDoubleSpendPoC.test.js`](../test/SelfDoubleSpendPoC.test.js)) and using BN254 (flagged insecure against classical attacks by the Ethereum Foundation on December 6, 2026). **Do not deploy to mainnet.** See [Known Critical Flaws & Post-Mortem](../README.md#known-critical-flaws--post-mortem) for full technical analysis.

> **New to this repository?** Read this 5-minute walkthrough to understand both the prototype's Chaumian/RLN mechanics and why the naive slashing-as-compensation model breaks down in practice, before diving into the Circom circuits, Solidity contracts, or benchmarks in [README.md](../README.md).

---

## 1. The Core Problem & Original Design Hypothesis

Digital files can be copied for free. If Alice has a digital $10 note on her phone and **neither Alice nor Bob has internet access**, no pure software system on Earth can *physically stop* Alice from copying the bytes on her phone and paying both Bob and Charlie offline.

Historically, offline digital cash explored two main paths:

- **Secure hardware (TEEs, smartcards, Secure Elements):** Trust a manufacturer's silicon to erase the note after spending. If the chip is broken or the vendor is compromised, the currency fails — and standard web browsers cannot participate.
- **Online mint checks (standard crypto / custodial e-cash):** Require an internet round-trip on every transfer, which breaks down during blackouts, in rural areas, on subways, or under censorship.

**What `zk-offline-cash` tested (RLN-style algebraic attribution + slashing):**

Drawing on **RLN (Rate Limiting Nullifier, EF PSE)**, this prototype explored ex-post cryptographic attribution and collateral slashing:

- **Spend once (honestly):** A zero-knowledge proof hides who you are and which note you spent. Nobody on Ethereum can link the redemption back to you.
- **Spend twice (conflicting challenges):** Once two checks for the same note reach the chain with distinct challenges, the smart contract algebraically extracts the signer's Ethereum address and triggers collateral slashing (potentially cascading through Web of Trust guarantors).

**Why this hypothesis fails as an economic guarantee (Post-Mortem summary):**
In a pseudonymous network without real-world identity accountability or secure hardware, **slashing does not guarantee victim compensation or economic finality**. As reproduced in [`test/SelfDoubleSpendPoC.test.js`](../test/SelfDoubleSpendPoC.test.js), a malicious issuer (Alice) can reconnect before her victim, submit repeated self-double-spends to a second address she controls, **bypass the 14-day withdrawal timelock**, drain her own bond plus her guarantors' entire stake, and leave the honest merchant with **0 ETH (`shortfall`)**. This echoes the conclusions of **Overdraft** research: without trusted hardware, offline double-spending cannot be prevented or converted into risk-free compensation — it can only be bounded via credit risk limits and real-world/social accountability.

---

## 2. Walkthrough of the 4 Protocol Layers

The prototype is built from four composable layers. Each targets a specific technical mechanism — while exhibiting the documented economic and cryptographic boundaries noted below.

### Layer 1 — The Base Anonymous Note (The RLN Line Trick)

Before going offline, Alice deposits collateral (`depositBond`) and mints a fixed-value note (`mintNote`). Inside the note commitment — stored as a leaf in an anonymous Poseidon Merkle tree — Alice hides three private numbers:

- `s` — a secret serial number (used to derive a unique `nullifier` when spent)
- `b` — Alice's Ethereum address
- `a` — a fresh random secret slope

Think of `(a, b)` as defining a straight line: **`y = a * x + b`** (computed modulo the BN254 prime `R`).

When Alice pays Bob offline:
1. Bob generates a fresh random `nonce` and shows a QR code containing `{ recipient: Bob, nonce }`. This hashes to a challenge point `x`.
2. Alice's phone computes `y = a * x + b` and generates a Groth16 proof (`spend.circom`) in ~425 ms inside WASM proving: *"My note really sits inside this Merkle root, this `nullifier` belongs to it, and `(x, y)` lies on its secret line."*
3. Bob verifies the proof locally in ~10 ms with **zero internet**, checks that the Merkle root is in his synced cache, validates epoch expiration against his local device clock, checks his local `nullifier` database for replays or on-the-spot double-spends, and saves the accepted check in `localStorage`.

**How linear key recovery works:**
- **One point `(x1, y1)` reveals nothing.** Infinitely many lines pass through a single point, so Bob and the blockchain learn zero information about Alice's address `b`.
- **Two points `(x1, y1)` and `(x2, y2)` uniquely define the line.** If the same `nullifier` is submitted with a second distinct challenge `x2`, the contract computes the slope `a = (y2 - y1) / (x2 - x1)` and the intercept `b = y1 - a * x1` in Solidity — unmasking Alice and invoking `_slashCascade`. *(Note: the contract pays slashed funds to whichever recipient address submitted the conflicting spend, which is exactly what enables the self-double-spend exploit in `test/SelfDoubleSpendPoC.test.js`.)*

---

### Layer 2 — Web of Trust & Cascading Slashing (Depth 0 → 1 → 2)

Requiring every user to lock 100% personal ETH collateral *on top of* the ETH inside their notes is capital-inefficient.

`zk-offline-cash` lets peers **vouch** for each other on-chain (`vouch(borrower, limit)`):

- **Example:** Suppose Alice locks `0.01 ETH` herself. Eve locks `0.005 ETH` and vouches `0.01 ETH` for Alice. Frank locks `0.01 ETH` and vouches `0.01 ETH` for Eve.
- Alice's **Effective Coverage** is `0.02 ETH` (`0.01` own + `0.005` from Eve + `0.005` flowing from Frank through Eve), letting her mint 2 notes in the current epoch.
- **Single-Borrower Cycle & Diamond Protection:** What if Eve and Frank vouch `1 ETH` for *each other* while only depositing `0.005 ETH` each? `getEffectiveCoverage()` tracks every visited address's remaining ETH bond in memory across Depth 0, 1, and 2 (capped at 8 direct guarantors per node) so the same ETH is not double-counted within a single borrower's graph. *(However, `OfflineCash.sol` still allows a guarantor's single bond to be double-counted across multiple separate borrowers — see [Post-Mortem](../README.md#2-secondary-protocol-weaknesses).)*
- **Cascade Slashing Mechanics (Naive Case vs. Adversarial Case):** In the naive demo where Alice does *not* front-run victims, a triple-spend drains Alice (Depth 0), then Eve (Depth 1), then Frank (Depth 2). In an adversarial setting, however, Alice can self-double-spend repeatedly to her own second address and **steal Eve's and Frank's collateral directly** before honest victims reconnect (see [`test/SelfDoubleSpendPoC.test.js`](../test/SelfDoubleSpendPoC.test.js)).

---

### Layer 3 — Anonymous 2-Hop Chains & Targeted Fork Attribution

Physical cash doesn't stop after one transaction — Bob should be able to take the check Alice gave him and forward it to Charlie while **everyone is still offline**.

Here is how `Alice → Bob → Charlie` works without leaking either Alice or Bob on an honest spend:

1. **Online Setup:** Bob registers an anonymous forwarder identity leaf (`idCommit`) in the epoch's Identity Merkle Tree (requiring collateral or Web of Trust coverage).
2. **Hop 0 (Alice → Bob, Offline):** Instead of giving Alice his Ethereum address, Bob generates fresh one-time secrets `(hopSalt, a1)` and shows Alice an anonymous commitment `hopCommit` + `nonce0`. Alice signs a `spend.circom` proof binding her note to `hopCommit`.
3. **Hop 1 (Bob → Charlie, Offline):** Later, Charlie shows Bob `{ recipient: Charlie, nonce1 }`. Bob generates a `hop.circom` proof (~418 ms in WASM) proving: *"I own an `idCommit` in the Identity Tree, it uses the exact same address `b1` inside `hopCommit`, and `y1 = a1 * x1 + b1`."* Bob hands Charlie the bundled 2-hop check (2,166 bytes, transmitted automatically as a 5-frame animated `ZKC` QR code).
4. **Online Settlement (`redeemChain`):** Charlie verifies both proofs, epoch expiry, and local nullifiers offline (~18.5 ms total), persists the check in `localStorage`, and submits `redeemChain(h0, h1)` once back online.

**Targeted Fork Attribution (`ChainForkDetected`):**
- **Honest chain:** Neither Alice's nor Bob's address appears in calldata or events. Charlie receives `NOTE_VALUE`.
- **Alice cheated (Fork at Hop 0):** Alice already spent the note directly to Dave, then also gave it to Bob. The contract compares the two Hop-0 points `(x0, y0)`, recovers **Alice**, emits `ChainForkDetected(nullifier, 0, Alice)`, slashes Alice, and leaves **Bob's bond untouched**.
- **Bob cheated (Fork at Hop 1):** Alice was honest, but Bob forwarded that same Hop-0 check to both Charlie and Dave. The contract sees `firstHop1[nullifier][hopCommit]` already exists, compares the two Hop-1 points `(x1, y1)`, recovers **Bob**, emits `ChainForkDetected(nullifier, 1, Bob)`, slashes Bob (and Bob's guarantors like Eve), and **keeps Alice anonymous and unslashed**.

---

### Layer 4 — Epochs & 14-Day Asymmetric Timelocks

Without withdrawal delays, a cheater could double-spend offline, rush back online before their victim, call `withdrawBond()` (or have their guarantor call `vouch(alice, 0)`), and empty the bond before the victim reconnects.

`OfflineCash.sol` attempts to mitigate direct withdrawal front-running with two rules:

1. **7-Day Epochs + 7-Day Claim Window (14 Days Total):** Every 7 days, fresh Note and Identity Merkle trees open (`Epoch #0`, `Epoch #1`, ...). Every root from Epoch `e` expires 7 days after Epoch `e` ends. In `redeemChain`, the note's epoch and the forwarder ID's epoch **must match** (`Epoch mismatch`).
2. **Asymmetric 14-Day Timelocks:**
   - **Adding collateral** (`depositBond`, increasing `vouch`) takes effect **immediately**.
   - **Removing collateral** (`requestWithdrawBond`, `requestVouchReduction`) **immediately shrinks available capacity** (blocking new mints or ID registrations), while keeping **full bonds and full vouch limits slashable during the 14-day delay**.
   - If the cheater waits passively after requesting withdrawal, a victim can slash the pending bond before maturity so `executeWithdrawBond()` pays `0 ETH`.
   - **Why this still breaks in practice:** A malicious issuer does not need to wait 14 days — by self-double-spending their own note to a second address they control via `_handleMultiSpend`, they force `_slashCascade` to immediately transfer their own locked bond (and their guarantors' bonds) out of the contract in seconds, bypassing the timelock completely (see [`test/SelfDoubleSpendPoC.test.js`](../test/SelfDoubleSpendPoC.test.js)).

---

## 3. Hands-On Walkthrough

### Part A — Localhost Sandbox (3 Scenarios in 5 Minutes)

Start the local Hardhat EVM node, deploy all 5 contracts, and open the web app:

```bash
# Terminal 1 — Start local Hardhat node
npm run node

# Terminal 2 — Deploy contracts & launch frontend
npm run deploy:local
npm run frontend:dev
```

Open `http://127.0.0.1:5173`. You can click **? Demo Guide** in the top bar at any time for a built-in cheat sheet.

#### Scenario 1: Honest Anonymous 2-Hop Transfer (`Alice → Bob → Charlie`)
1. **Online Setup:**
   - Open **Alice**: click **Deposit Bond 0.01 ETH**, then **Mint Note 0.01 ETH**.
   - Open **Bob → 🔁 Offline Forwarding (Hop 1)**: click **Register ID in Epoch #0 (0.01 ETH)**.
   - Open **Charlie**: click **Sync Merkle Root Cache (Online)** (syncs note roots, identity roots, and epoch expiry parameters).
2. **Go Offline:** Click **Simulated OFFLINE: OFF** in the top bar so it switches to **OFFLINE (RPC Blocked)**. Watch the `RPC` counter freeze from this point on.
3. **Hop 0 (`Alice → Bob`):**
   - In **Bob → Forwarding → Step 1**, click **Create Forwarding Challenge (hopCommit + nonce0)** and click **Copy JSON**.
   - Switch to **Alice**, paste it into *2. Recipient or Forwarder Challenge*, click **🔁 Sign Forwardable Hop-0 Check (WASM)**, and click **Copy JSON**.
   - Back in **Bob → Step 1**, paste the Hop-0 check and click **Verify Hop-0 Check Offline (0 RPC)**. It verifies proof, epoch expiry, and local nullifier DB in ~10 ms and saves to Bob's inbox in `localStorage`.
4. **Hop 1 (`Bob → Charlie`):**
   - Switch to **Charlie**, click **Generate Fresh Challenge (QR)**, and click **Copy JSON**.
   - Switch to **Bob → Step 2**, paste Charlie's challenge, and click **🔁 Generate hopProof & Build 2-Hop Check (WASM)**. Notice the 5-frame animated `ZKC` QR code (~2.2 KB) generated at `0 RPC`. Click **Copy JSON**.
   - Switch to **Charlie**, paste it into *Incoming Check*, and click **Verify Check Offline (WASM)**. All offline checks (recipient/nonce, cached roots, local-clock epoch expiry, local nullifier DB, and both Groth16 proofs) turn green, and the check is saved automatically to `localStorage` (try reloading the page while offline — the pending check remains intact!).
5. **Settle Online:** Disable **OFFLINE** mode in the top bar and click **Redeem Saved Chain (0.01 ETH · redeemChain)** in **Charlie**. Charlie receives `+0.01 ETH` while neither Alice nor Bob appears on-chain, and the saved check is marked `Redeemed`.

#### Scenario 2: Bob Cheats on Hop 1 + Cascade Slashing (`Bob → Eve`)
1. **Fresh state (optional):** Restart `npm run node` + `npm run deploy:local` and click **Reset Cache** in the top bar.
2. **Wire the Trust Graph:** Open **Trust Graph** and click **⚡ Hop-1 Preset (Bob 0.005 + Eve 0.01 → Bob)**.
3. **Setup Participants:** Deposit & mint 1 note as **Alice**, register Bob's ID in **Bob → Forwarding**, and click **Sync Merkle Root Cache** on both **Charlie** and **Dave**.
4. **Honest Hop 0:** Send 1 Hop-0 check from **Alice** to **Bob** (same as Scenario 1 Step 3).
5. **Bob Double-Forwards (Hop-1 Fork):**
   - In **Bob → Step 2**, forward that Hop-0 check to **Charlie** (using Charlie's challenge), verify & **Redeem Saved Chain** in **Charlie** (Charlie gets `+0.01 ETH` normally).
   - Return to **Bob → Step 2**, select the *same* Hop-0 check (now tagged `Forwarded (1×)`), paste **Dave**'s challenge, and click **⚠ Forward Again (Hop-1 Fork #2)**.
6. **Watch Targeted Slashing:** Paste the second chain into **Dave**, verify offline, and click **Redeem Saved Chain**. Dave receives `+0.01 ETH` with a red banner: `FORK AT HOP 1 (Cheater: Bob · Hop 0 stays hidden!)`, showing **Depth 0: Bob (-0.005 ETH)** and **Depth 1: Eve (-0.005 ETH)**. Switch to **Trust Graph** to see the red slashed nodes & edges — while **Alice's bond remains untouched and her identity remains secret**.

#### Scenario 3: Timelock Front-Running Mechanics (`+15 days`)
1. **Mint & Request Exit:** In **Alice**, deposit bond (`0.01 ETH`) and mint 1 note. In the **Bond Withdrawal Timelock (14 days)** box, click **Request Withdraw (14d)**. Observe *Available Bond* drop to `0.0000 ETH` while *Full Bond (slashable)* stays `0.0100 ETH`.
2. **Double-Spend During Timelock (Passive Cheater Demo):** Sync roots on **Bob** and **Charlie**, sign that same note for **Bob** and then for **Charlie**, and redeem both online. Charlie slashes Alice's full `0.01 ETH` bond through her active withdrawal request. *(To see how an active attacker bypasses this exact timelock by self-double-spending to a second address, run `npx hardhat test test/SelfDoubleSpendPoC.test.js`.)*
3. **Fast-Forward Time:** Click **⏩ +15 days (Expire)** in the top epoch bar, then return to **Alice** and click **Execute After Timelock** — Alice receives **0 ETH**. Any unredeemed Epoch #0 note now reverts on-chain with `Epoch expired` (and offline verification rejects newly presented expired checks against cached epoch parameters).

---

### Part B — Real Two-Smartphone Airplane Mode Test (Base Sepolia + HTTPS PWA)

To test face-to-face offline transfers between two real phones on Base Sepolia testnet:

1. **Deploy to Base Sepolia:**
   Configure `.env` with `DEPLOYER_PRIVATE_KEY` (funded with Base Sepolia testnet ETH) and run:
   ```bash
   npm run deploy:base-sepolia
   ```
   This deploys all 5 contracts (`NOTE_VALUE = 0.001 ETH`) and writes the live addresses into `frontend/src/contracts.json`.
2. **Build & Serve Over HTTPS:**
   Mobile browsers require HTTPS (secure context) for both Service Workers and rear camera QR scanning. Build the production PWA (`npm run frontend:build`) and host `frontend/dist/` on any static HTTPS host or an HTTPS tunnel (`cloudflared tunnel --url http://127.0.0.1:4173` while running `npm --prefix frontend run preview`).
3. **Prepare Both Phones Online:**
   - Open the HTTPS URL on **Phone A (Payer)** and **Phone B (Recipient)** and switch the network dropdown to **Base Sepolia (0.001 ETH)**.
   - Each phone automatically creates a built-in **Burner Wallet** (or connects MetaMask). Fund Phone A with ~0.005 Base Sepolia ETH and Phone B with a tiny amount of ETH for redemption gas.
   - On Phone A (**Payer** tab): deposit bond (`0.001 ETH`), mint a note (`0.001 ETH`), and tap **Sync Merkle Trees**.
   - On Phone B (**Recipient** tab): tap **Sync Merkle Root Cache (Online)**.
   - On **both phones**, tap **Warm Up Cache** in the top bar until the chip turns green (`PWA: OK (10/10) · SW`, caching all 11.36 MB of WASM/zkey/vkey/snarkjs assets).
4. **Turn On Real Airplane Mode on Both Phones:**
   - Notice the top bar automatically detects `✈ AIRPLANE MODE (Offline)` via `navigator.onLine`.
   - Phone B generates a challenge QR → Phone A scans it with the rear camera → Phone A generates the Groth16 proof in WASM and displays an animated `ZKC` QR → Phone B scans all frames, verifies locally (proof, cached root, local-clock expiry, and local nullifier DB) with **0 RPC requests**, and persists the accepted check in `localStorage`.
5. **Reconnect & Settle:**
   - Disable Airplane Mode on Phone B and tap **Redeem Saved Check (0.001 ETH · redeemNote)** — tap the **tx link** to inspect the settlement on `sepolia.basescan.org`.

---

## 4. FAQ & Post-Mortem Questions

### 1. Does collateral slashing guarantee that a cheated offline merchant gets compensated?
**No.** This is the central post-mortem finding of the repository. Even when Alice and her guarantors have ample collateral on-chain, `OfflineCash.sol` cannot tell whether a redemption recipient is an honest merchant or a Sybil address owned by Alice. As demonstrated in [`test/SelfDoubleSpendPoC.test.js`](../test/SelfDoubleSpendPoC.test.js), Alice can reconnect first and submit repeated `redeemNote` transactions with distinct challenges to her second address — reclaiming her own bond immediately (bypassing the 14-day timelock), draining her guarantor's entire bond, and leaving the honest merchant with **0 ETH (`shortfall = NOTE_VALUE`)**. Even capping slashing to 1 payout per note does not prevent Alice from front-running the merchant.

### 2. What happens if I reload the browser offline or clear `localStorage`?
- **Reloading offline:** Verified direct and 2-hop checks, cached epoch parameters, and the local database of accepted `nullifier`s are all persisted to `localStorage`, so refreshing or reopening the PWA in Airplane Mode preserves pending unredeemed checks.
- **Clearing browser storage:** `localStorage` holds your private note secrets (`s, a`), forwarder secrets, cached Merkle trees, accepted unredeemed checks, and local nullifier history. Clearing `localStorage` can cause **permanent loss of unspent notes and unredeemed offline checks** on your device, though it never erases on-chain bond liabilities.

### 3. Why do notes expire at the end of an epoch, and how does offline expiry checking work?
Epochs bound how long honest bonds must remain locked (`WITHDRAW_DELAY = 14 days`) and keep per-epoch Merkle trees small. During offline verification, the PWA compares the note root's cached epoch expiration timestamp against `Date.now()` and rejects expired checks with a warning. **Important caveat:** offline expiry validation necessarily relies on the **local device clock** (a skewed device clock cannot detect chain time until reconnection). In this prototype, unredeemed expired notes remain in contract custody without an issuer reclaim path.

### 4. What does the offline recipient verify locally before accepting a check?
During offline verification, the recipient's browser executes a Groth16 pairing verification in WASM (~8–10 ms) against `spend_vkey.json` / `hop_vkey.json`, alongside four local checks:
1. The proof's `root` (and `idRoot` for chains) exists in the synced root cache (and both share the same epoch for chains).
2. The root's epoch has not expired according to cached epoch parameters and the local device clock.
3. The check's `nullifier` (and `hop1Nullifier` / challenge) is checked against the device's local `localStorage` nullifier database: exact replays are rejected immediately, and a reused `nullifier` with a different challenge triggers an **on-the-spot double-spend alert**. *(Note: this only catches double-spends presented to the same merchant device; it cannot detect notes spent simultaneously at a different offline merchant.)*
4. The challenge `x` matches the recipient's own address and fresh random `nonce`.

### 5. What if someone accidentally submits the exact same check twice?
- **Offline (same merchant device):** The local nullifier database immediately rejects the check as a duplicate replay without adding a second entry.
- **On-chain:** Because both submissions have identical `(nullifier, x)` (or `(nullifier, hopCommit, x1)`), `OfflineCash.sol` reverts cleanly with `"Replay detected"` and nobody is slashed.

### 6. Why fixed ETH denominations and animated QR codes?
Fixed ETH denominations (`0.01 ETH` localhost / `0.001 ETH` Base Sepolia) kept the research prototype focused on minimal Circom circuits without ERC-20 approval or UTXO change/range-proof complexity. Camera-based animated QR (`ZKC`) works across both iOS Safari and Android Chrome PWAs without requiring Android-only Web NFC.

### 7. Is the cryptography (`pot13` Groth16 on BN254) safe for mainnet funds?
**No — for two independent reasons:**
1. **BN254 classical insecurity:** On **December 6, 2026**, the Ethereum Foundation warned that the **BN254** curve should be considered **insecure even against classical (non-quantum) attacks** (estimated ~78-bit security). Forging proofs over a broken curve would allow draining all ETH from `OfflineCash.sol`.
2. **Local single-party trusted setup (`pot13`):** The prototype's proving keys were generated locally with deterministic development entropy rather than a public MPC ceremony.

Migrating to Noir / UltraHonk over BN254 does **not** resolve the underlying curve risk. Any production-oriented redesign must move off BN254 completely to **BLS12-381** or a transparent hash-based **STARK** proving system.
