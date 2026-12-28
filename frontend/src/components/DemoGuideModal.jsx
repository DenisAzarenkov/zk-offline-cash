import { useEffect, useState } from "react";

export default function DemoGuideModal({ onClose, onJumpToTab }) {
  const [tab, setTab] = useState("how");

  useEffect(() => {
    function handleKeyDown(e) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  function jump(targetTab) {
    if (onJumpToTab) {
      onJumpToTab(targetTab);
    }
    onClose();
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card guide-modal-card"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Offline ZK Cash Demo Guide"
      >
        <div className="modal-header">
          <div>
            <span className="pill pill-zk">INTERACTIVE WALKTHROUGH</span>
            <h3 style={{ marginTop: 6 }}>Offline ZK Cash — Demo Guide</h3>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onClose}
            aria-label="Close guide"
          >
            ✕
          </button>
        </div>

        <div className="guide-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "how"}
            className={`guide-tab ${tab === "how" ? "guide-tab-active" : ""}`}
            onClick={() => setTab("how")}
          >
            How It Works (60s)
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "scenarios"}
            className={`guide-tab ${tab === "scenarios" ? "guide-tab-active" : ""}`}
            onClick={() => setTab("scenarios")}
          >
            Step-by-Step Scenarios (3)
          </button>
        </div>

        <div className="guide-body">
          {tab === "how" ? (
            <div className="guide-section-list">
              <div className="alert alert-danger" style={{ marginTop: 0 }}>
                <strong>Research Prototype &amp; Economic Post-Mortem:</strong>{" "}
                Unaudited — educational/testnet use only, do not deploy to
                mainnet. Contains a documented critical self-double-spend &amp;
                guarantor-draining exploit (<code>_handleMultiSpend</code>, see{" "}
                <code>test/SelfDoubleSpendPoC.test.js</code>) and uses BN254
                (flagged insecure against classical attacks by the Ethereum
                Foundation on Dec 6, 2026). Slashing does{" "}
                <strong>not</strong> guarantee victim compensation or economic
                finality.
              </div>

              <div className="guide-card">
                <div className="guide-card-title">
                  <span className="pill pill-zk">1</span>
                  <strong>The RLN Line Trick: <code>y = a · x + b (mod R)</code></strong>
                </div>
                <p>
                  Inspired by RLN (Rate Limiting Nullifier, EF PSE), Alice
                  commits her Ethereum address <code>b</code> with a secret
                  random slope <code>a</code> into an anonymous Poseidon Merkle
                  tree. To pay offline, the recipient hands her a random
                  challenge <code>x</code> and Alice returns one point{" "}
                  <code>(x, y)</code> plus a Groth16 proof.
                </p>
                <p className="muted small">
                  <strong>One spend = anonymous</strong> (infinite lines pass
                  through 1 point). <strong>Two spends = key recovery</strong>{" "}
                  (two points solve for <code>b</code> on-chain, unmasking Alice
                  and triggering slashing — though not preventing a Sybil
                  self-double-spend).
                </p>
              </div>

              <div className="guide-card">
                <div className="guide-card-title">
                  <span className="pill pill-online">2</span>
                  <strong>Anonymous 2-Hop Chains &amp; Targeted Fork Attribution</strong>
                </div>
                <p>
                  Alice can pay Bob offline (<strong>Hop 0</strong>) using Bob&apos;s
                  one-time <code>hopCommit</code>, and Bob can forward that exact
                  value offline to Charlie (<strong>Hop 1</strong>) using{" "}
                  <code>hop.circom</code>. When Charlie settles{" "}
                  <code>redeemChain()</code>, neither Alice nor Bob appears on-chain.
                </p>
                <p className="muted small">
                  <strong>Hop 0 vs Hop 1 Fork:</strong> If Alice double-spends, the
                  contract emits <code>ChainForkDetected(..., 0, Alice)</code> and
                  leaves Bob&apos;s bond intact. If Bob double-forwards, it emits{" "}
                  <code>ChainForkDetected(..., 1, Bob)</code>, slashes Bob, and keeps
                  Alice anonymous.
                </p>
              </div>

              <div className="guide-card">
                <div className="guide-card-title">
                  <span className="pill pill-zk">3</span>
                  <strong>Cascading Web of Trust (Depth 0 → 1 → 2)</strong>
                </div>
                <p>
                  Peers can vouch for each other on-chain (e.g., Frank vouches for
                  Eve, Eve vouches for Alice or Bob) to unlock note issuance without
                  putting up 100% personal collateral. Single-target cycle &amp;
                  diamond checks prevent double-counting within one borrower&apos;s
                  graph.
                </p>
                <p className="muted small">
                  On a conflicting spend, slashing drains the cheater&apos;s own
                  bond first (Depth 0), then cascades into Depth 1 and Depth 2
                  guarantors toward the submitting recipient.{" "}
                  <strong>Known flaw:</strong> because the contract cannot
                  distinguish an honest merchant from a Sybil address, Alice can
                  self-double-spend to drain her guarantors&apos; bonds first and
                  leave honest victims with <code>0 ETH</code> shortfall.
                </p>
              </div>

              <div className="guide-card">
                <div className="guide-card-title">
                  <span className="pill pill-warn">4</span>
                  <strong>Epochs, 14-Day Timelocks &amp; Offline Client Checks</strong>
                </div>
                <p>
                  Each epoch rotates fresh Note and Identity Merkle trees (7-day
                  issuance + 7-day claim window = 14 days). Bond withdrawals and
                  vouch reductions require a 14-day timelock against direct exit
                  front-running (though bypassed by self-double-spending via{" "}
                  <code>_handleMultiSpend</code>).
                </p>
                <p className="muted small">
                  In the offline PWA, verified checks are persisted to{" "}
                  <code>localStorage</code>, checked against cached epoch expiry
                  (relying on the local device clock), and verified against a
                  local <code>nullifier</code> database to block replays and
                  flag on-the-spot double-spend attempts.
                </p>
              </div>
            </div>
          ) : (
            <div className="guide-section-list">
              <div className="guide-callout small">
                <strong>Tip for Localhost Sandbox:</strong> All 3 scenarios run
                locally against Hardhat (<code>npm run node</code> +{" "}
                <code>npm run deploy:local</code>). Toggle{" "}
                <strong>Simulated OFFLINE</strong> in the top bar during offline steps
                and watch the <code>RPC</code> counter stay frozen!
              </div>

              <div className="guide-card">
                <div className="guide-card-header">
                  <div>
                    <span className="pill pill-online">SCENARIO 1</span>
                    <h4>Honest Anonymous 2-Hop Transfer (Alice → Bob → Charlie)</h4>
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => jump("alice")}
                  >
                    Open Alice →
                  </button>
                </div>
                <ol className="guide-steps">
                  <li>
                    <strong>Online Prep:</strong> In <strong>Alice</strong>, click{" "}
                    <em>Deposit Bond</em>, then <em>Mint Note</em>. In{" "}
                    <strong>Bob → Offline Forwarding (Hop 1)</strong>, click{" "}
                    <em>Register ID</em>. In <strong>Charlie</strong>, click{" "}
                    <em>Sync Merkle Root Cache</em>.
                  </li>
                  <li>
                    <strong>Go Offline:</strong> Flip <strong>Simulated OFFLINE</strong>{" "}
                    ON in the top bar (all RPC calls are now blocked).
                  </li>
                  <li>
                    <strong>Hop 0 (Alice → Bob):</strong> In{" "}
                    <strong>Bob → Forwarding → Step 1</strong>, click{" "}
                    <em>Create Forwarding Challenge</em> and copy JSON. Paste it in{" "}
                    <strong>Alice</strong>, click <em>Sign Forwardable Hop-0 Check</em>,
                    copy the output, and verify it in Bob&apos;s Step 1.
                  </li>
                  <li>
                    <strong>Hop 1 (Bob → Charlie):</strong> In <strong>Charlie</strong>,
                    click <em>Generate Fresh Challenge</em> and copy JSON. Paste it in{" "}
                    <strong>Bob → Forwarding → Step 2</strong>, generate the 2-hop
                    check (notice the 5-frame animated ZKC QR), copy it to{" "}
                    <strong>Charlie</strong>, and click <em>Verify Check Offline</em>.
                  </li>
                  <li>
                    <strong>Settle Online:</strong> Turn OFFLINE back OFF and click{" "}
                    <em>Redeem Chain</em> in Charlie. Charlie receives ETH while neither
                    Alice nor Bob is revealed!
                  </li>
                </ol>
              </div>

              <div className="guide-card">
                <div className="guide-card-header">
                  <div>
                    <span className="pill pill-danger">SCENARIO 2</span>
                    <h4>Bob Cheats on Hop 1 + Cascade Slashing (Bob → Eve)</h4>
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => jump("trust")}
                  >
                    Open Trust Graph →
                  </button>
                </div>
                <ol className="guide-steps">
                  <li>
                    <strong>Setup Preset:</strong> In <strong>Trust Graph</strong>,
                    click <em>⚡ Hop-1 Preset (Bob 0.005 + Eve 0.01 → Bob)</em>. Then
                    deposit &amp; mint 1 note as <strong>Alice</strong>, register
                    Bob&apos;s ID in <strong>Bob → Forwarding</strong>, and sync root
                    caches on <strong>Charlie</strong> and <strong>Dave</strong>.
                  </li>
                  <li>
                    <strong>Alice Pays Bob Honestly (Hop 0):</strong> Complete one
                    Hop-0 transfer from Alice to Bob (same as Scenario 1 Step 3).
                  </li>
                  <li>
                    <strong>Bob Double-Forwards (Hop-1 Fork):</strong> In{" "}
                    <strong>Bob → Step 2</strong>, forward that <em>same</em> Hop-0
                    check first to <strong>Charlie</strong>, and then a second time to{" "}
                    <strong>Dave</strong> (using Dave&apos;s challenge).
                  </li>
                  <li>
                    <strong>Targeted Cascade Slashing:</strong> Redeem in{" "}
                    <strong>Charlie</strong> first (pays Charlie normally), then redeem
                    in <strong>Dave</strong>. Watch{" "}
                    <code>FORK AT HOP 1 (Cheater: Bob)</code> slash Bob (-0.005 ETH,
                    Depth 0) and Eve (-0.005 ETH, Depth 1) while{" "}
                    <strong>Alice stays anonymous &amp; untouched</strong>!
                  </li>
                </ol>
              </div>

              <div className="guide-card">
                <div className="guide-card-header">
                  <div>
                    <span className="pill pill-warn">SCENARIO 3</span>
                    <h4>Timelock Mechanics (+15 Days · Passive Cheater Demo)</h4>
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => jump("alice")}
                  >
                    Open Alice →
                  </button>
                </div>
                <ol className="guide-steps">
                  <li>
                    <strong>Mint &amp; Request Early Exit:</strong> As{" "}
                    <strong>Alice</strong>, deposit bond and mint 1 note. Then in{" "}
                    <em>Bond Withdrawal Timelock (14 days)</em>, click{" "}
                    <em>Request Withdraw (14d)</em>. Notice <em>Available Bond</em>{" "}
                    drops to 0 (blocking new mints) while <em>Full Bond</em> stays
                    slashable.
                  </li>
                  <li>
                    <strong>Double-Spend During Timelock:</strong> Sign the same note
                    for <strong>Bob</strong> and <strong>Charlie</strong>, and redeem
                    both. Charlie slashes Alice&apos;s full bond right through her
                    pending withdrawal request!
                  </li>
                  <li>
                    <strong>Fast-Forward +15 Days:</strong> Click{" "}
                    <em>⏩ +15 days (Expire)</em> in the epoch bar, then click{" "}
                    <em>Execute After Timelock</em> in Alice — payout is{" "}
                    <strong>0 ETH</strong>, and any unredeemed Epoch #0 note now reverts
                    with <code>Epoch expired</code>.
                  </li>
                </ol>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
