# How zk-offline-cash Works (Plain-English Guide)

> **New to this repository?** Read this 5-minute walkthrough first to build full intuition before diving into the Circom circuits, Solidity contracts, or benchmarks in [README.md](../README.md).

---

## 1. The Core Problem & Intuition

Digital files can be copied for free. If Alice has a digital $10 note on her phone and **neither Alice nor Bob has internet access**, no pure software system on Earth can *physically stop* Alice from copying the bytes on her phone and paying both Bob and Charlie offline.

Historically, offline digital cash tried one of two paths:

- **Secure hardware (TEEs, smartcards, custom chips):** Trust a manufacturer's silicon to erase the note after spending. If the chip is broken or the vendor is compromised, the whole currency collapses — and normal web browsers can't participate.
- **Online mint checks (standard crypto / custodial e-cash):** Require an internet round-trip on every transfer, which breaks down completely during blackouts, in rural areas, on subways, or under censorship.

**`zk-offline-cash` takes the cryptographic deterrence approach (Chaumian e-cash + ZK + slashing):**

Instead of trying to make copying impossible offline, we make **cheating mathematically suicidal**:

- **Spend honestly (once):** Your zero-knowledge proof hides who you are and which note you spent. Nobody on Ethereum can link the redemption back to you.
- **Spend dishonestly (twice):** The moment the second victim comes online and submits their check, the smart contract algebraically extracts **your exact Ethereum address** from the two checks, slashes your locked collateral (and, if needed, your Web of Trust guarantors), and **compensates the victim automatically**.

---

## 2. Walkthrough of the 4 Protocol Layers

The protocol is built from four composable layers. Each solves one concrete real-world attack.

### Layer 1 — The Base Anonymous Note (The Line Trick)

Before going offline, Alice deposits collateral (`depositBond`) and mints a fixed-value note (`mintNote`). Inside the note commitment — stored as a leaf in an anonymous Poseidon Merkle tree — Alice hides three private numbers:

- `s` — a secret serial number (used to derive a unique `nullifier` when spent)
- `b` — Alice's Ethereum address
- `a` — a fresh random secret slope

Think of `(a, b)` as defining a straight line: **`y = a * x + b`** (computed modulo the BN254 prime `R`).

When Alice pays Bob offline:
1. Bob generates a fresh random `nonce` and shows a QR code containing `{ recipient: Bob, nonce }`. This hashes to a challenge point `x`.
2. Alice's phone computes `y = a * x + b` and generates a Groth16 proof (`spend.circom`) in ~425 ms inside WASM proving: *"My note really sits inside this Merkle root, this `nullifier` belongs to it, and `(x, y)` lies on its secret line."*
3. Bob verifies the proof locally in ~10 ms with **zero internet** and checks that the Merkle root is in his synced cache.

**Why this works:**
- **One point `(x1, y1)` reveals nothing.** Infinitely many lines pass through a single point, so Bob and the blockchain learn zero information about Alice's address `b`.
- **Two points `(x1, y1)` and `(x2, y2)` uniquely define the line.** If Alice also pays Charlie with the same note (same `nullifier`, different challenge `x2`), the contract computes the slope `a = (y2 - y1) / (x2 - x1)` and the intercept `b = y1 - a * x1` right in Solidity — unmasking Alice and slashing her bond to pay Charlie.

---

### Layer 2 — Web of Trust & Cascading Slashing (Depth 0 → 1 → 2)

Requiring every user to lock 100% personal ETH collateral *on top of* the ETH inside their notes is capital-inefficient for everyday users.

`zk-offline-cash` lets trusted peers **vouch** for each other on-chain (`vouch(borrower, limit)`):

- **Example:** Suppose Alice locks `0.01 ETH` herself. Eve locks `0.005 ETH` and vouches `0.01 ETH` for Alice. Frank locks `0.01 ETH` and vouches `0.01 ETH` for Eve.
- Alice's **Effective Coverage** is now `0.02 ETH` (`0.01` own + `0.005` from Eve + `0.005` flowing from Frank through Eve), letting her mint 2 notes (or absorb a triple-spend).
- **Cycle & Diamond Protection:** What if Eve and Frank vouch `1 ETH` for *each other* while only depositing `0.005 ETH` each? `getEffectiveCoverage()` tracks every visited address's remaining ETH bond in memory across Depth 0, 1, and 2 (capped at 8 direct guarantors per node) so the same ETH can **never be counted twice**.
- **Automatic Cascade Slashing:** If Alice cheats twice (triple-spend), the first victim gets the note's ETH, the second victim drains Alice's `0.01 ETH` bond (Depth 0), and the third victim triggers a cascade: `-0.005 ETH` from Eve (Depth 1) and `-0.005 ETH` from Frank (Depth 2) — resulting in **0 ETH shortfall**.

---

### Layer 3 — Anonymous 2-Hop Chains & Targeted Fork Attribution

Physical cash doesn't stop after one transaction — Bob should be able to take the cash Alice just gave him and spend it with Charlie while **everyone is still offline**.

Here is how `Alice → Bob → Charlie` works without leaking either Alice or Bob:

1. **Online Setup:** Bob registers an anonymous forwarder identity leaf (`idCommit`) in the epoch's Identity Merkle Tree (requiring collateral or Web of Trust coverage).
2. **Hop 0 (Alice → Bob, Offline):** Instead of giving Alice his Ethereum address, Bob generates fresh one-time secrets `(hopSalt, a1)` and shows Alice an anonymous commitment `hopCommit` + `nonce0`. Alice signs a `spend.circom` proof binding her note to `hopCommit`.
3. **Hop 1 (Bob → Charlie, Offline):** Later, Charlie shows Bob `{ recipient: Charlie, nonce1 }`. Bob generates a `hop.circom` proof (~418 ms in WASM) proving: *"I own an `idCommit` in the Identity Tree, it uses the exact same address `b1` inside `hopCommit`, and `y1 = a1 * x1 + b1`."* Bob hands Charlie the bundled 2-hop check (2,166 bytes, transmitted automatically as a 5-frame animated `ZKC` QR code).
4. **Online Settlement (`redeemChain`):** Charlie verifies both proofs offline (~18.5 ms total) and submits `redeemChain(h0, h1)` once back online.

**Targeted Fork Attribution (`ChainForkDetected`):**
- **Honest chain:** Neither Alice's nor Bob's address appears in calldata or events. Charlie gets paid.
- **Alice cheated (Fork at Hop 0):** Alice already spent the note directly to Dave, then also gave it to Bob. The contract compares the two Hop-0 points `(x0, y0)`, recovers **Alice**, emits `ChainForkDetected(nullifier, 0, Alice)`, slashes Alice, and leaves **Bob's bond completely untouched**.
- **Bob cheated (Fork at Hop 1):** Alice was honest, but Bob forwarded that same Hop-0 check to both Charlie and Dave. The contract sees `firstHop1[nullifier][hopCommit]` already exists, compares the two Hop-1 points `(x1, y1)`, recovers **Bob**, emits `ChainForkDetected(nullifier, 1, Bob)`, slashes Bob (and Bob's guarantors like Eve), and **keeps Alice 100% anonymous and unslashed**.

---

### Layer 4 — Epochs & 14-Day Asymmetric Timelocks

Without timelocks, a cheater could double-spend offline, rush back online before their victim, call `withdrawBond()` (or have their guarantor call `vouch(alice, 0)`), and leave an empty wallet when the victim arrives.

`OfflineCash.sol` closes this with two coordinated rules:

1. **7-Day Epochs + 7-Day Claim Window (14 Days Total):** Every 7 days, fresh Note and Identity Merkle trees open (`Epoch #0`, `Epoch #1`, ...). Every root from Epoch `e` expires 7 days after Epoch `e` ends. In `redeemChain`, the note's epoch and the forwarder ID's epoch **must match** (`Epoch mismatch`), preventing a forwarder from using an expiring Epoch-0 ID to forward an Epoch-1 note.
2. **Asymmetric 14-Day Timelocks:**
   - **Adding collateral** (`depositBond`, increasing `vouch`) takes effect **immediately**.
   - **Removing collateral** (`requestWithdrawBond`, `requestVouchReduction`) **immediately shrinks your available capacity** (blocking new mints or ID registrations), while keeping **100% of your full bond and full vouch limit slashable for the entire 14-day delay**.
   - If you cheated before requesting withdrawal, the victim still slashes your full bond during those 14 days. When the 14 days finish, `executeWithdrawBond()` pays `min(requested, remainingBond)` — which is **0 ETH** if you were slashed.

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
   - Open **Charlie**: click **Sync Merkle Root Cache (Online)**.
2. **Go Offline:** Click **Simulated OFFLINE: OFF** in the top bar so it switches to **OFFLINE (RPC Blocked)**. Watch the `RPC` counter freeze from this point on.
3. **Hop 0 (`Alice → Bob`):**
   - In **Bob → Forwarding → Step 1**, click **Create Forwarding Challenge (hopCommit + nonce0)** and click **Copy JSON**.
   - Switch to **Alice**, paste it into *2. Recipient or Forwarder Challenge*, click **🔁 Sign Forwardable Hop-0 Check (WASM)**, and click **Copy JSON**.
   - Back in **Bob → Step 1**, paste the Hop-0 check and click **Verify Hop-0 Check Offline (0 RPC)**. It verifies in ~10 ms and saves to Bob's inbox.
4. **Hop 1 (`Bob → Charlie`):**
   - Switch to **Charlie**, click **Generate Fresh Challenge (QR)**, and click **Copy JSON**.
   - Switch to **Bob → Step 2**, paste Charlie's challenge, and click **🔁 Generate hopProof & Build 2-Hop Check (WASM)**. Notice the 5-frame animated `ZKC` QR code (~2.2 KB) generated at `0 RPC`. Click **Copy JSON**.
   - Switch to **Charlie**, paste it into *Incoming Check*, and click **Verify Check Offline (WASM)**. All 5 offline checks turn green!
5. **Settle Online:** Disable **OFFLINE** mode in the top bar and click **Redeem Chain (0.01 ETH · redeemChain)** in **Charlie**. Charlie receives `+0.01 ETH` while neither Alice nor Bob appears on-chain.

#### Scenario 2: Bob Cheats on Hop 1 + Cascade Slashing (`Bob → Eve`)
1. **Fresh state (optional):** Restart `npm run node` + `npm run deploy:local` and click **Reset Cache** in the top bar.
2. **Wire the Trust Graph:** Open **Trust Graph** and click **⚡ Hop-1 Preset (Bob 0.005 + Eve 0.01 → Bob)**.
3. **Setup Participants:** Deposit & mint 1 note as **Alice**, register Bob's ID in **Bob → Forwarding**, and click **Sync Merkle Root Cache** on both **Charlie** and **Dave**.
4. **Honest Hop 0:** Send 1 Hop-0 check from **Alice** to **Bob** (same as Scenario 1 Step 3).
5. **Bob Double-Forwards (Hop-1 Fork):**
   - In **Bob → Step 2**, forward that Hop-0 check to **Charlie** (using Charlie's challenge), verify & **Redeem Chain** in **Charlie** (Charlie gets `+0.01 ETH` normally).
   - Return to **Bob → Step 2**, select the *same* Hop-0 check (now tagged `Forwarded (1×)`), paste **Dave**'s challenge, and click **⚠ Forward Again (Hop-1 Fork #2)**.
6. **Watch Targeted Slashing:** Paste the second chain into **Dave**, verify offline, and click **Redeem Chain**. Dave receives `+0.01 ETH` with a red banner: `FORK AT HOP 1 (Cheater: Bob · Hop 0 stays hidden!)`, showing **Depth 0: Bob (-0.005 ETH)** and **Depth 1: Eve (-0.005 ETH)**. Switch to **Trust Graph** to see the red slashed nodes & edges — while **Alice's bond remains untouched and her identity remains secret**.

#### Scenario 3: Timelock Front-Running Defense (`+15 days`)
1. **Mint & Request Exit:** In **Alice**, deposit bond (`0.01 ETH`) and mint 1 note. In the **Bond Withdrawal Timelock (14 days)** box, click **Request Withdraw (14d)**. Observe *Available Bond* drop to `0.0000 ETH` while *Full Bond (slashable)* stays `0.0100 ETH`.
2. **Double-Spend During Timelock:** Sync roots on **Bob** and **Charlie**, sign that same note for **Bob** and then for **Charlie**, and redeem both online. Charlie slashes Alice's full `0.01 ETH` bond right through her active withdrawal request!
3. **Fast-Forward Time:** Click **⏩ +15 days (Expire)** in the top epoch bar, then return to **Alice** and click **Execute After Timelock** — Alice receives **0 ETH**. Any unredeemed Epoch #0 note now reverts with `Epoch expired`.

---

### Part B — Real Two-Smartphone Airplane Mode Test (Base Sepolia + HTTPS PWA)

To demo face-to-face offline payments between two real phones with zero internet:

1. **Deploy to Base Sepolia:**
   Configure `.env` with `DEPLOYER_PRIVATE_KEY` (funded with Base Sepolia ETH) and run:
   ```bash
   npm run deploy:base-sepolia
   ```
   This deploys all 5 contracts (`NOTE_VALUE = 0.001 ETH`) and writes the live addresses into `frontend/src/contracts.json`.
2. **Build & Serve Over HTTPS:**
   Mobile browsers require HTTPS (secure context) for both Service Workers and rear camera QR scanning. Build the production PWA (`npm run frontend:build`) and host `frontend/dist/` on any static HTTPS host (e.g., Vercel, Netlify, Cloudflare Pages) or an HTTPS tunnel (`cloudflared tunnel --url http://127.0.0.1:4173` while running `npm --prefix frontend run preview`).
3. **Prepare Both Phones Online:**
   - Open the HTTPS URL on **Phone A (Payer)** and **Phone B (Recipient)** and switch the network dropdown to **Base Sepolia (0.001 ETH)**.
   - Each phone automatically creates a built-in **Burner Wallet** (or connects MetaMask). Fund Phone A with ~0.005 Base Sepolia ETH (tap **Address QR** to scan from a faucet/wallet) and Phone B with a tiny amount of ETH for redemption gas.
   - On Phone A (**Payer** tab): deposit bond (`0.001 ETH`), mint a note (`0.001 ETH`), and tap **Sync Merkle Trees**.
   - On Phone B (**Recipient** tab): tap **Sync Merkle Root Cache (Online)**.
   - On **both phones**, tap **Warm Up Cache** in the top bar until the chip turns green (`PWA: OK (10/10) · SW`, caching all 11.36 MB of WASM/zkey/vkey/snarkjs assets).
4. **Turn On Real Airplane Mode on Both Phones:**
   - Notice the top bar automatically detects `✈ AIRPLANE MODE (Offline)` via `navigator.onLine`.
   - Phone B generates a challenge QR → Phone A scans it with the rear camera → Phone A generates the Groth16 proof in WASM and displays an animated `ZKC` QR → Phone B scans all frames and verifies the proof locally with **0 RPC requests**.
5. **Reconnect & Settle:**
   - Disable Airplane Mode on Phone B and tap **Redeem Check (0.001 ETH · redeemNote)** — tap the **tx link** to inspect the anonymous settlement on `sepolia.basescan.org`.

---

## 4. FAQ

### 1. What if Alice mints 1 note and double-spends it to 100 merchants offline?
The smart contract enforces `getEffectiveCoverage(alice) >= (mintedNotesInEpoch + 1) * NOTE_VALUE`, so Alice always has at least `1 × NOTE_VALUE` of slashable collateral (her own bond plus Web of Trust vouches) backing her note. The first merchant receives the note's escrowed ETH, and the second merchant receives Alice's slashed bond (and any Depth 1/2 guarantor bonds). If Alice scams 100 merchants with a single `0.01 ETH` note backed by only `0.01 ETH` of collateral, victims #3 through #100 will experience a `shortfall > 0` because slashing cannot seize more ETH than exists in the graph. In practice, offline merchants treat high-collateral / well-vouched communities accordingly, and Alice permanently burns her on-chain identity, reputation, and every guarantor's stake for a single capped fraud event.

### 2. Can someone steal funds or erase their liability by clearing browser cache / `localStorage`?
No. `localStorage` only holds *your own* private secrets (unspent note secrets `s, a`, Bob's forwarder secrets, and cached Merkle leaves). All bonds, vouch edges, Merkle roots, and nullifiers live immutably on-chain. Clearing your browser cache only risks losing access to your own unspent notes — it never erases your bond liability or lets you bypass slashing.

### 3. Why do notes expire at the end of an epoch? Isn't expiring cash inconvenient?
Epochs serve two critical security roles:
1. **Bounded bond lockups:** Honest payers and guarantors need a deterministic date when they can withdraw their bond safely (`WITHDRAW_DELAY = 14 days`). Without an expiration deadline on old notes, bonds would have to stay locked forever in case a 3-year-old double-spend showed up.
2. **Compact Merkle trees:** Rotating trees every 7 days keeps proofs fast and memory usage small.
In the current prototype, unredeemed expired notes remain in contract custody; Milestone 1 on the roadmap adds an issuer reclaim path after expiry.

### 4. How does an offline recipient know a check isn't completely fabricated?
During offline verification, the recipient's browser runs a real **Groth16 pairing verification in WASM** (~8–10 ms) against the exact verifying key (`spend_vkey.json` / `hop_vkey.json`), checking three things simultaneously:
1. The proof's `root` (and `idRoot` for chains) matches an authentic on-chain Merkle root synced prior to going offline.
2. The proof's public challenge `x` was derived from the recipient's **own address and fresh random `nonce`** (so an attacker cannot hand them a check meant for someone else or replay an old QR).
3. The cryptographic proof is mathematically valid — impossible to forge without knowing the secret preimage of a real deposited note in that Merkle tree.

### 5. What if someone accidentally submits the exact same check twice (or re-scans a QR)?
Nothing bad happens and **nobody gets slashed**. Because both submissions have the identical `(nullifier, x)` (or `(nullifier, hopCommit, x1)`), `OfflineCash.sol` catches it via `seenChallenge` / `seenHop1Challenge` and cleanly reverts with `"Replay detected"`. Slashing *only* triggers when two cryptographically valid proofs exist for the same nullifier with **two different challenges** `x1 != x2` — which can only be produced by the secret key holder intentionally signing twice.

### 6. Why fixed ETH denominations and animated QR codes instead of USDC and NFC?
- **Fixed ETH denominations (`0.01 ETH` localhost / `0.001 ETH` Base Sepolia):** Keeps the prototype focused on the core cryptographic primitives (2-hop fork attribution, Web of Trust cascading, and timelocks) without ERC-20 approval overhead or range-proof circuits. Variable amounts with change notes and ERC-20/USDC support are planned in Milestone 2.
- **Animated QR (`ZKC`) over NFC:** Camera-based QR scanning works across *both* iOS Safari and Android Chrome PWAs today (Web NFC is Android-only and absent on iOS). Adding Web NFC tap-to-pay alongside compact binary/Base45 QR payloads is planned in Milestone 3.

### 7. Is the current `pot13` trusted setup safe for mainnet funds?
**No.** The prototype uses a local single-party Powers of Tau (`pot13`, `2^13 = 8,192` constraints) generated by `scripts/build-circuits.sh` with development entropy. It is strictly for research, hackathons, and testnets (Hardhat / Base Sepolia). Moving to mainnet requires either a public multi-party ceremony (PSE Perpetual Powers of Tau + Phase 2) or migrating circuits to a transparent/universal proving system such as **Noir / UltraHonk** (Milestone 3).
