import { useMemo, useState } from "react";
import { ethers } from "ethers";
import { ACCOUNTS, shortHex } from "../lib/constants";
import {
  formatDurationSec,
  formatTxError,
  getOfflineCashSignerContract,
} from "../lib/rpc";
import TxLink from "./TxLink";

const ALL_BOND_ACTORS = [ACCOUNTS.alice, ACCOUNTS.bob, ACCOUNTS.eve, ACCOUNTS.frank];
const GUARANTOR_ACTORS = [ACCOUNTS.eve, ACCOUNTS.frank];
const BORROWER_OPTIONS = [ACCOUNTS.alice, ACCOUNTS.bob, ACCOUNTS.eve, ACCOUNTS.frank];

const EDGE_DEFINITIONS = [
  { key: "eveToAlice", fromId: "eve", toId: "alice", label: "Eve → Alice" },
  { key: "eveToBob", fromId: "eve", toId: "bob", label: "Eve → Bob" },
  { key: "frankToEve", fromId: "frank", toId: "eve", label: "Frank → Eve" },
  { key: "frankToAlice", fromId: "frank", toId: "alice", label: "Frank → Alice" },
  { key: "frankToBob", fromId: "frank", toId: "bob", label: "Frank → Bob" },
  { key: "eveToFrank", fromId: "eve", toId: "frank", label: "Eve → Frank" },
];

function depthBadgeLabel(depth) {
  if (depth === 0) return "Depth 0";
  if (depth === 1) return "Depth 1";
  return "Depth 2";
}

export default function TrustGraphTab({
  networkConfig,
  offlineMode,
  epochInfo,
  graphState,
  onRefreshAll,
}) {
  const isLocalhost = networkConfig.isLocalhost;
  const noteValueEth = epochInfo?.noteValueEth || networkConfig.noteValueEth;

  const [busy, setBusy] = useState("");
  const [statusMsg, setStatusMsg] = useState(null);

  // Localhost sandbox forms
  const [bondActorId, setBondActorId] = useState("eve");
  const [bondAmount, setBondAmount] = useState("0.005");
  const [withdrawActorId, setWithdrawActorId] = useState("alice");
  const [withdrawAmount, setWithdrawAmount] = useState("0.01");
  const [vouchFromId, setVouchFromId] = useState("eve");
  const [vouchToId, setVouchToId] = useState("alice");
  const [vouchAmount, setVouchAmount] = useState("0.01");
  const [redFromId, setRedFromId] = useState("eve");
  const [redToId, setRedToId] = useState("bob");
  const [redNewLimit, setRedNewLimit] = useState("0");

  // Base Sepolia arbitrary-address vouching forms
  const [testnetBorrowerAddr, setTestnetBorrowerAddr] = useState("");
  const [testnetVouchAmt, setTestnetVouchAmt] = useState(noteValueEth);
  const [testnetRedNewLimit, setTestnetRedNewLimit] = useState("0");
  const [testnetBondAmt, setTestnetBondAmt] = useState(noteValueEth);
  const [testnetWithdrawAmt, setTestnetWithdrawAmt] = useState(noteValueEth);

  const blockTimestamp = epochInfo?.blockTimestamp ?? Math.floor(Date.now() / 1000);
  const nodes = graphState?.nodes;
  const edges = graphState?.edges;
  const slashSteps = graphState?.slashSteps || [];

  const slashSummary = useMemo(() => {
    const steps = graphState?.slashSteps || [];
    const doubleSpends = graphState?.doubleSpends || [];
    const perAccount = { alice: 0n, bob: 0n, eve: 0n, frank: 0n };
    let eveDepth1 = false;
    let frankDepth1 = false;
    let frankDepth2 = false;

    const bobCheated = doubleSpends.some(
      (ds) => ds.cheater.toLowerCase() === ACCOUNTS.bob.address.toLowerCase()
    );
    const aliceCheated = doubleSpends.some(
      (ds) => ds.cheater.toLowerCase() === ACCOUNTS.alice.address.toLowerCase()
    );

    for (const s of steps) {
      if (s.accountId && perAccount[s.accountId] !== undefined) {
        perAccount[s.accountId] += s.amountWei;
      }
      if (s.accountId === "eve" && s.depth === 1) eveDepth1 = true;
      if (s.accountId === "frank" && s.depth === 1) frankDepth1 = true;
      if (s.accountId === "frank" && s.depth === 2) frankDepth2 = true;
    }

    return {
      aliceSlashed: perAccount.alice > 0n,
      bobSlashed: perAccount.bob > 0n,
      eveSlashed: perAccount.eve > 0n,
      frankSlashed: perAccount.frank > 0n,
      aliceTotal: ethers.formatEther(perAccount.alice),
      bobTotal: ethers.formatEther(perAccount.bob),
      eveTotal: ethers.formatEther(perAccount.eve),
      frankTotal: ethers.formatEther(perAccount.frank),
      edgeEveToAliceHit: aliceCheated && (eveDepth1 || frankDepth2),
      edgeEveToBobHit: bobCheated && (eveDepth1 || frankDepth2),
      edgeFrankToEveHit: frankDepth2,
      edgeFrankToAliceHit: aliceCheated && frankDepth1,
    };
  }, [graphState]);

  const selectedWithdrawNode = nodes?.[withdrawActorId] || null;
  const selectedWithdrawReq = selectedWithdrawNode?.withdrawRequest;
  const selectedWithdrawRemSec = selectedWithdrawReq?.active
    ? Math.max(0, selectedWithdrawReq.unlockTime - blockTimestamp)
    : 0;

  const selectedRedEdgeKey =
    EDGE_DEFINITIONS.find((e) => e.fromId === redFromId && e.toId === redToId)
      ?.key || null;
  const selectedRedEdge = selectedRedEdgeKey ? edges?.[selectedRedEdgeKey] : null;
  const selectedRedReq = selectedRedEdge?.reduction;
  const selectedRedRemSec = selectedRedReq?.active
    ? Math.max(0, selectedRedReq.unlockTime - blockTimestamp)
    : 0;

  // --- Shared tx runners ---
  async function runDeposit(actorId, amountStr) {
    setBusy("bond");
    setStatusMsg(null);
    try {
      const contract = await getOfflineCashSignerContract(actorId);
      const tx = await contract.depositBond({
        value: ethers.parseEther(amountStr.trim()),
      });
      const receipt = await tx.wait();
      setStatusMsg({
        type: "success",
        text: `Deposited bond +${amountStr} ETH.`,
        txHash: receipt.hash,
      });
      await onRefreshAll();
    } catch (err) {
      setStatusMsg({ type: "danger", text: formatTxError(err) });
    } finally {
      setBusy("");
    }
  }

  async function runRequestWithdraw(actorId, amountStr) {
    setBusy("req-withdraw");
    setStatusMsg(null);
    try {
      const contract = await getOfflineCashSignerContract(actorId);
      const tx = await contract.requestWithdrawBond(
        ethers.parseEther(amountStr.trim())
      );
      const receipt = await tx.wait();
      setStatusMsg({
        type: "warning",
        text: `Requested withdrawal of ${amountStr} ETH (14-day timelock).`,
        txHash: receipt.hash,
      });
      await onRefreshAll();
    } catch (err) {
      setStatusMsg({ type: "danger", text: formatTxError(err) });
    } finally {
      setBusy("");
    }
  }

  async function runCancelWithdraw(actorId) {
    setBusy("cancel-withdraw");
    setStatusMsg(null);
    try {
      const contract = await getOfflineCashSignerContract(actorId);
      const tx = await contract.cancelWithdrawBond();
      const receipt = await tx.wait();
      setStatusMsg({
        type: "success",
        text: "Withdrawal request canceled.",
        txHash: receipt.hash,
      });
      await onRefreshAll();
    } catch (err) {
      setStatusMsg({ type: "danger", text: formatTxError(err) });
    } finally {
      setBusy("");
    }
  }

  async function runExecuteWithdraw(actorId) {
    setBusy("exec-withdraw");
    setStatusMsg(null);
    try {
      const contract = await getOfflineCashSignerContract(actorId);
      const tx = await contract.executeWithdrawBond();
      const receipt = await tx.wait();
      setStatusMsg({
        type: "success",
        text: "Timelocked bond withdrawal executed.",
        txHash: receipt.hash,
      });
      await onRefreshAll();
    } catch (err) {
      setStatusMsg({ type: "danger", text: formatTxError(err) });
    } finally {
      setBusy("");
    }
  }

  async function runVouch(actorId, borrowerAddress, limitStr) {
    setBusy("vouch");
    setStatusMsg(null);
    try {
      const normalized = ethers.getAddress(borrowerAddress.trim());
      const contract = await getOfflineCashSignerContract(actorId);
      const tx = await contract.vouch(
        normalized,
        ethers.parseEther(limitStr.trim())
      );
      const receipt = await tx.wait();
      setStatusMsg({
        type: "success",
        text: `Vouch limit for ${shortHex(normalized)} set to ${limitStr} ETH.`,
        txHash: receipt.hash,
      });
      await onRefreshAll();
    } catch (err) {
      setStatusMsg({ type: "danger", text: formatTxError(err) });
    } finally {
      setBusy("");
    }
  }

  async function runRequestReduction(actorId, borrowerAddress, newLimitStr) {
    setBusy("req-red");
    setStatusMsg(null);
    try {
      const normalized = ethers.getAddress(borrowerAddress.trim());
      const contract = await getOfflineCashSignerContract(actorId);
      const tx = await contract.requestVouchReduction(
        normalized,
        ethers.parseEther(newLimitStr.trim())
      );
      const receipt = await tx.wait();
      setStatusMsg({
        type: "warning",
        text: `Requested vouch reduction for ${shortHex(normalized)} down to ${newLimitStr} ETH (14-day timelock).`,
        txHash: receipt.hash,
      });
      await onRefreshAll();
    } catch (err) {
      setStatusMsg({ type: "danger", text: formatTxError(err) });
    } finally {
      setBusy("");
    }
  }

  async function runExecuteReduction(actorId, borrowerAddress) {
    setBusy("exec-red");
    setStatusMsg(null);
    try {
      const normalized = ethers.getAddress(borrowerAddress.trim());
      const contract = await getOfflineCashSignerContract(actorId);
      const tx = await contract.executeVouchReduction(normalized);
      const receipt = await tx.wait();
      setStatusMsg({
        type: "success",
        text: `Vouch reduction for ${shortHex(normalized)} finalized.`,
        txHash: receipt.hash,
      });
      await onRefreshAll();
    } catch (err) {
      setStatusMsg({ type: "danger", text: formatTxError(err) });
    } finally {
      setBusy("");
    }
  }

  async function handleAliceCascadePreset() {
    setBusy("preset-alice");
    setStatusMsg({ type: "info", text: "Setting up Alice Depth-2 cascade preset…" });
    try {
      const eveContract = await getOfflineCashSignerContract("eve");
      const frankContract = await getOfflineCashSignerContract("frank");
      await (await eveContract.depositBond({ value: ethers.parseEther("0.005") })).wait();
      await (await eveContract.vouch(ACCOUNTS.alice.address, ethers.parseEther("0.01"))).wait();
      await (await frankContract.depositBond({ value: ethers.parseEther("0.01") })).wait();
      await (await frankContract.vouch(ACCOUNTS.eve.address, ethers.parseEther("0.01"))).wait();
      await onRefreshAll();
      setStatusMsg({
        type: "success",
        text: "Alice cascade preset ready! Eve (0.005) → Alice (0.01), Frank (0.01) → Eve (0.01).",
      });
    } catch (err) {
      setStatusMsg({ type: "danger", text: formatTxError(err) });
    } finally {
      setBusy("");
    }
  }

  async function handleBobHop1Preset() {
    setBusy("preset-bob");
    setStatusMsg({ type: "info", text: "Setting up Bob Hop-1 cascade preset…" });
    try {
      const bobContract = await getOfflineCashSignerContract("bob");
      const eveContract = await getOfflineCashSignerContract("eve");
      await (await bobContract.depositBond({ value: ethers.parseEther("0.005") })).wait();
      await (await eveContract.depositBond({ value: ethers.parseEther("0.01") })).wait();
      await (await eveContract.vouch(ACCOUNTS.bob.address, ethers.parseEther("0.01"))).wait();
      await onRefreshAll();
      setStatusMsg({
        type: "success",
        text: "Bob Hop-1 preset ready! Bob (0.005) + Eve (0.01 → Bob 0.01).",
      });
    } catch (err) {
      setStatusMsg({ type: "danger", text: formatTxError(err) });
    } finally {
      setBusy("");
    }
  }

  // --- PUBLIC TESTNET VIEW (Base Sepolia) ---
  if (!isLocalhost) {
    const selfNode = graphState?.selfNode;
    const guarantors = graphState?.guarantors || [];
    const selfReq = selfNode?.withdrawRequest;
    const selfRemSec = selfReq?.active
      ? Math.max(0, selfReq.unlockTime - blockTimestamp)
      : 0;

    return (
      <div className="stack">
        <section className="card">
          <div className="card-header">
            <div>
              <span className="pill pill-zk">
                WEB OF TRUST · {networkConfig.name}
              </span>
              <h2>Your Trust Graph Node & Guarantors</h2>
              <div className="muted small">
                Vouch for other addresses and manage 14-day anti-frontrunning timelocks
              </div>
            </div>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onRefreshAll}
              disabled={offlineMode}
            >
              ↻ Refresh
            </button>
          </div>

          <p className="helper-tip">
            Guarantors back borrowers up to 2 hops deep; if a borrower double-spends, slashing drains Depth 0 → Depth 1 → Depth 2 automatically.
          </p>

          <div className="stats-row">
            <div className="stat-tile">
              <div className="stat-label">Full Bond (slashable)</div>
              <div className="stat-value mono accent-emerald">
                {selfNode ? `${Number(selfNode.bondFormatted).toFixed(5)} ETH` : "—"}
              </div>
            </div>
            <div className="stat-tile">
              <div className="stat-label">Available Bond (for mints)</div>
              <div className="stat-value mono">
                {selfNode
                  ? `${Number(selfNode.availableBondFormatted).toFixed(5)} ETH`
                  : "—"}
              </div>
            </div>
            <div className="stat-tile stat-tile-highlight">
              <div className="stat-label">Effective Coverage (Depth 2)</div>
              <div className="stat-value mono accent-zk">
                {selfNode
                  ? `${Number(selfNode.coverageFormatted).toFixed(5)} ETH`
                  : "—"}
              </div>
            </div>
            <div className="stat-tile">
              <div className="stat-label">Direct Guarantors</div>
              <div className="stat-value mono">{guarantors.length}</div>
            </div>
          </div>

          {guarantors.length > 0 && (
            <div className="field">
              <div className="field-label">Your Direct Guarantors (Depth 1)</div>
              <div className="cascade-steps-list">
                {guarantors.map((g) => (
                  <div key={g.address} className="slash-feed-item mono small">
                    <div>
                      <strong>{shortHex(g.address, 10, 8)}</strong> · Bond:{" "}
                      <span className="accent-emerald">
                        {Number(g.node.bondFormatted).toFixed(4)} ETH
                      </span>{" "}
                      · Limit:{" "}
                      <span className="accent-zk">
                        {Number(g.edge.formatted).toFixed(4)} ETH
                      </span>
                      {g.edge.reduction.active && (
                        <span className="accent-amber">
                          {" "}
                          (⏳ reducing to {g.edge.reduction.newLimitFormatted} ETH)
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {statusMsg && (
            <div className={`alert alert-${statusMsg.type}`}>
              {statusMsg.text}{" "}
              {statusMsg.txHash && <TxLink hash={statusMsg.txHash} />}
            </div>
          )}
        </section>

        <div className="tab-grid">
          <section className="card">
            <div className="card-header">
              <div>
                <span className="pill pill-online">Bond & Withdrawal Timelock</span>
                <h2>Your Bond on {networkConfig.name}</h2>
              </div>
            </div>

            <div className="form-row">
              <input
                type="text"
                className="input mono"
                value={testnetBondAmt}
                onChange={(e) => setTestnetBondAmt(e.target.value)}
                placeholder={noteValueEth}
              />
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => runDeposit("alice", testnetBondAmt)}
                disabled={busy !== "" || !networkConfig.deployed}
              >
                Deposit Bond (ETH)
              </button>
            </div>

            <div className="timelock-box">
              <div className="timelock-header">
                <strong>Bond Withdrawal (14d timelock)</strong>
                {selfReq?.active && (
                  <span className="pill pill-warn">
                    {selfRemSec === 0
                      ? `✓ Ready: ${selfReq.amountFormatted} ETH`
                      : `⏳ ${selfReq.amountFormatted} ETH · ${formatDurationSec(selfRemSec)}`}
                  </span>
                )}
              </div>
              <div className="form-row" style={{ marginTop: 8 }}>
                <input
                  type="text"
                  className="input mono"
                  value={testnetWithdrawAmt}
                  onChange={(e) => setTestnetWithdrawAmt(e.target.value)}
                  placeholder={noteValueEth}
                />
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => runRequestWithdraw("alice", testnetWithdrawAmt)}
                  disabled={busy !== "" || !networkConfig.deployed}
                >
                  Request Withdraw
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => runCancelWithdraw("alice")}
                  disabled={busy !== "" || !selfReq?.active}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => runExecuteWithdraw("alice")}
                  disabled={busy !== "" || !selfReq?.active}
                >
                  Execute
                </button>
              </div>
            </div>
          </section>

          <section className="card">
            <div className="card-header">
              <div>
                <span className="pill pill-zk">Vouching (vouch)</span>
                <h2>Vouch for a Peer&apos;s Address</h2>
              </div>
            </div>

            <div className="field">
              <label className="field-label">Borrower Address (0x…)</label>
              <input
                type="text"
                className="input mono"
                style={{ width: "100%" }}
                value={testnetBorrowerAddr}
                onChange={(e) => setTestnetBorrowerAddr(e.target.value)}
                placeholder="0x..."
              />
            </div>

            <div className="form-row">
              <input
                type="text"
                className="input mono"
                value={testnetVouchAmt}
                onChange={(e) => setTestnetVouchAmt(e.target.value)}
                placeholder={noteValueEth}
              />
              <button
                type="button"
                className="btn btn-primary"
                onClick={() =>
                  runVouch("alice", testnetBorrowerAddr, testnetVouchAmt)
                }
                disabled={
                  busy !== "" || !testnetBorrowerAddr.trim() || !networkConfig.deployed
                }
              >
                Vouch (ETH)
              </button>
            </div>

            <div className="timelock-box">
              <div className="timelock-header">
                <strong>Reduce Vouch Limit (14d timelock)</strong>
              </div>
              <div className="form-row" style={{ marginTop: 8 }}>
                <input
                  type="text"
                  className="input mono"
                  value={testnetRedNewLimit}
                  onChange={(e) => setTestnetRedNewLimit(e.target.value)}
                  placeholder="0"
                />
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() =>
                    runRequestReduction(
                      "alice",
                      testnetBorrowerAddr,
                      testnetRedNewLimit
                    )
                  }
                  disabled={
                    busy !== "" || !testnetBorrowerAddr.trim() || !networkConfig.deployed
                  }
                >
                  Request Reduction
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() =>
                    runExecuteReduction("alice", testnetBorrowerAddr)
                  }
                  disabled={
                    busy !== "" || !testnetBorrowerAddr.trim() || !networkConfig.deployed
                  }
                >
                  Finalize
                </button>
              </div>
            </div>
          </section>
        </div>

        <section className="card">
          <div className="card-header">
            <div>
              <span className="pill pill-danger">EVENTS · CascadeSlashStep</span>
              <h2>Cascade Slashing Feed ({slashSteps.length})</h2>
            </div>
          </div>
          {slashSteps.length === 0 ? (
            <div className="empty-state">
              No <code>CascadeSlashStep</code> events on {networkConfig.name} yet.
            </div>
          ) : (
            <div className="slash-feed">
              {slashSteps.map((step) => (
                <div key={step.key} className="slash-feed-item">
                  <div className="cascade-step-row mono small">
                    <span className={`depth-badge depth-${step.depth}`}>
                      {depthBadgeLabel(step.depth)}
                    </span>
                    <strong>{step.accountName}</strong>
                    <span className="muted">
                      ({shortHex(step.slashedAccount, 6, 4)})
                    </span>
                    <span
                      className="accent-crimson"
                      style={{ marginLeft: "auto", fontWeight: 700 }}
                    >
                      -{step.amountFormatted} ETH
                    </span>
                  </div>
                  <div className="mono small muted" style={{ marginTop: 4 }}>
                    nullifier: {shortHex(step.nullifier, 10, 6)} · block #
                    {step.blockNumber} · <TxLink hash={step.txHash} />
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    );
  }

  // --- LOCALHOST SANDBOX VIEW (full 4-node SVG graph + demo presets) ---
  const eveToAliceActive = edges && edges.eveToAlice.wei > 0n;
  const eveToBobActive = edges && edges.eveToBob.wei > 0n;
  const frankToEveActive = edges && edges.frankToEve.wei > 0n;
  const frankToAliceActive = edges && edges.frankToAlice.wei > 0n;
  const eveToFrankActive = edges && edges.eveToFrank.wei > 0n;

  return (
    <div className="stack">
      <section className="card">
        <div className="card-header">
          <div>
            <span className="pill pill-zk">
              WEB OF TRUST · DEPTH 2 · 14-DAY TIMELOCKS
            </span>
            <h2>Vouching Graph (Full vs Available Collateral)</h2>
            <div className="muted small">
              Nodes display full bond (slashable during timelock) vs available bond (usable for new mints)
            </div>
          </div>
          <div className="btn-row">
            <button
              type="button"
              className="btn btn-zk btn-sm"
              onClick={handleAliceCascadePreset}
              disabled={busy !== ""}
            >
              ⚡ Alice Preset (Eve 0.005 → Alice, Frank 0.01 → Eve)
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={handleBobHop1Preset}
              disabled={busy !== ""}
            >
              ⚡ Hop-1 Preset (Bob 0.005 + Eve 0.01 → Bob)
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onRefreshAll}
              disabled={offlineMode}
            >
              ↻ Refresh
            </button>
          </div>
        </div>

        <p className="helper-tip">
          Use one-click presets to wire up a Depth 0 → 1 → 2 vouching chain, or test anti-frontrunning by requesting a bond withdrawal / vouch reduction before slashing.
        </p>

        <div className="graph-svg-wrap">
          <svg
            viewBox="0 0 940 340"
            className="trust-svg"
            role="img"
            aria-label="Web of Trust graph: Frank -> Eve -> Alice and Bob"
          >
            <defs>
              <marker id="arrow-neutral" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#64748b" />
              </marker>
              <marker id="arrow-active" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#a855f7" />
              </marker>
              <marker id="arrow-slashed" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#ef4444" />
              </marker>
            </defs>

            <line
              x1="242" y1="168" x2="346" y2="168"
              stroke={slashSummary.edgeFrankToEveHit ? "#ef4444" : edges?.frankToEve?.reduction?.active ? "#f59e0b" : frankToEveActive ? "#a855f7" : "#334155"}
              strokeWidth={slashSummary.edgeFrankToEveHit ? 3.5 : frankToEveActive ? 2.5 : 1.5}
              strokeDasharray={!frankToEveActive && !slashSummary.edgeFrankToEveHit ? "5 5" : undefined}
              markerEnd={slashSummary.edgeFrankToEveHit ? "url(#arrow-slashed)" : frankToEveActive ? "url(#arrow-active)" : "url(#arrow-neutral)"}
            />
            <rect
              x="246" y="132" width="96" height="24" rx="6"
              fill={slashSummary.edgeFrankToEveHit ? "rgba(239,68,68,0.22)" : edges?.frankToEve?.reduction?.active ? "rgba(245,158,11,0.18)" : "#171c28"}
              stroke={slashSummary.edgeFrankToEveHit ? "#ef4444" : edges?.frankToEve?.reduction?.active ? "#f59e0b" : "#323e55"}
            />
            <text x="294" y="148" textAnchor="middle" fontSize="10.5" fontFamily="monospace" fill={slashSummary.edgeFrankToEveHit ? "#fca5a5" : edges?.frankToEve?.reduction?.active ? "#fde68a" : "#d8b4fe"}>
              {edges ? `${Number(edges.frankToEve.formatted).toFixed(3)}${edges.frankToEve.reduction.active ? "⏳" : ""} ETH` : "0 ETH"}
            </text>

            <path
              d="M 562 135 Q 618 90 676 86"
              fill="none"
              stroke={slashSummary.edgeEveToAliceHit ? "#ef4444" : edges?.eveToAlice?.reduction?.active ? "#f59e0b" : eveToAliceActive ? "#a855f7" : "#334155"}
              strokeWidth={slashSummary.edgeEveToAliceHit ? 3.5 : eveToAliceActive ? 2.5 : 1.5}
              strokeDasharray={!eveToAliceActive && !slashSummary.edgeEveToAliceHit ? "5 5" : undefined}
              markerEnd={slashSummary.edgeEveToAliceHit ? "url(#arrow-slashed)" : eveToAliceActive ? "url(#arrow-active)" : "url(#arrow-neutral)"}
            />
            <rect
              x="568" y="72" width="96" height="24" rx="6"
              fill={slashSummary.edgeEveToAliceHit ? "rgba(239,68,68,0.22)" : edges?.eveToAlice?.reduction?.active ? "rgba(245,158,11,0.18)" : "#171c28"}
              stroke={slashSummary.edgeEveToAliceHit ? "#ef4444" : edges?.eveToAlice?.reduction?.active ? "#f59e0b" : "#323e55"}
            />
            <text x="616" y="88" textAnchor="middle" fontSize="10.5" fontFamily="monospace" fill={slashSummary.edgeEveToAliceHit ? "#fca5a5" : edges?.eveToAlice?.reduction?.active ? "#fde68a" : "#d8b4fe"}>
              {edges ? `${Number(edges.eveToAlice.formatted).toFixed(3)}${edges.eveToAlice.reduction.active ? "⏳" : ""} ETH` : "0 ETH"}
            </text>

            <path
              d="M 562 198 Q 618 242 676 248"
              fill="none"
              stroke={slashSummary.edgeEveToBobHit ? "#ef4444" : edges?.eveToBob?.reduction?.active ? "#f59e0b" : eveToBobActive ? "#22c55e" : "#334155"}
              strokeWidth={slashSummary.edgeEveToBobHit ? 3.5 : eveToBobActive ? 2.5 : 1.5}
              strokeDasharray={!eveToBobActive && !slashSummary.edgeEveToBobHit ? "5 5" : undefined}
              markerEnd={slashSummary.edgeEveToBobHit ? "url(#arrow-slashed)" : eveToBobActive ? "url(#arrow-active)" : "url(#arrow-neutral)"}
            />
            <rect
              x="568" y="236" width="96" height="24" rx="6"
              fill={slashSummary.edgeEveToBobHit ? "rgba(239,68,68,0.22)" : edges?.eveToBob?.reduction?.active ? "rgba(245,158,11,0.18)" : "#171c28"}
              stroke={slashSummary.edgeEveToBobHit ? "#ef4444" : edges?.eveToBob?.reduction?.active ? "#f59e0b" : "#323e55"}
            />
            <text x="616" y="252" textAnchor="middle" fontSize="10.5" fontFamily="monospace" fill={slashSummary.edgeEveToBobHit ? "#fca5a5" : edges?.eveToBob?.reduction?.active ? "#fde68a" : "#86efac"}>
              {edges ? `${Number(edges.eveToBob.formatted).toFixed(3)}${edges.eveToBob.reduction.active ? "⏳" : ""} ETH` : "0 ETH"}
            </text>

            {eveToFrankActive && (
              <>
                <path d="M 380 245 Q 294 295 196 245" fill="none" stroke="#f59e0b" strokeWidth="2" strokeDasharray="4 4" markerEnd="url(#arrow-neutral)" />
                <text x="294" y="290" textAnchor="middle" fontSize="11" fontFamily="monospace" fill="#fbbf24">
                  Cycle Eve→Frank: {Number(edges.eveToFrank.formatted).toFixed(4)} ETH
                </text>
              </>
            )}

            {(frankToAliceActive || slashSummary.edgeFrankToAliceHit) && (
              <>
                <path d="M 135 92 Q 400 -5 676 48" fill="none" stroke={slashSummary.edgeFrankToAliceHit ? "#ef4444" : "#22c55e"} strokeWidth={slashSummary.edgeFrankToAliceHit ? 3 : 2} markerEnd={slashSummary.edgeFrankToAliceHit ? "url(#arrow-slashed)" : "url(#arrow-active)"} />
                <text x="410" y="28" textAnchor="middle" fontSize="11" fontFamily="monospace" fill={slashSummary.edgeFrankToAliceHit ? "#fca5a5" : "#4ade80"}>
                  Frank→Alice: {Number(edges.frankToAlice.formatted).toFixed(4)} ETH
                </text>
              </>
            )}

            <g transform="translate(26, 94)">
              <rect width="214" height="148" rx="14" fill={slashSummary.frankSlashed ? "rgba(239,68,68,0.16)" : "#131824"} stroke={slashSummary.frankSlashed ? "#ef4444" : nodes?.frank?.withdrawRequest?.active ? "#f59e0b" : "#323e55"} strokeWidth={slashSummary.frankSlashed ? 2.5 : 1.5} />
              <text x="16" y="26" fontSize="11" fontWeight="700" fill={slashSummary.frankSlashed ? "#fca5a5" : "#94a3b8"}>DEPTH 2 · GUARANTOR</text>
              <text x="16" y="50" fontSize="17" fontWeight="700" fill="#e6ebf5">Frank</text>
              <text x="16" y="68" fontSize="10.5" fontFamily="monospace" fill="#8b97ad">{shortHex(ACCOUNTS.frank.address, 8, 6)}</text>
              <text x="16" y="92" fontSize="11.5" fontFamily="monospace" fill="#4ade80">
                Full: {nodes ? `${Number(nodes.frank.bondFormatted).toFixed(4)} ETH` : "—"}
              </text>
              <text x="16" y="110" fontSize="11.5" fontFamily="monospace" fill={nodes?.frank?.withdrawRequest?.active ? "#fbbf24" : "#cbd5e1"}>
                Avail: {nodes ? `${Number(nodes.frank.availableBondFormatted).toFixed(4)} ETH` : "—"}
              </text>
              {slashSummary.frankSlashed ? (
                <text x="16" y="132" fontSize="11.5" fontWeight="700" fontFamily="monospace" fill="#f87171">⚡ SLASH: -{slashSummary.frankTotal} ETH</text>
              ) : nodes?.frank?.withdrawRequest?.active ? (
                <text x="16" y="132" fontSize="10.5" fontFamily="monospace" fill="#fbbf24">⏳ Withdraw {nodes.frank.withdrawRequest.amountFormatted} ETH</text>
              ) : null}
            </g>

            <g transform="translate(348, 94)">
              <rect width="214" height="148" rx="14" fill={slashSummary.eveSlashed ? "rgba(239,68,68,0.16)" : "#131824"} stroke={slashSummary.eveSlashed ? "#ef4444" : nodes?.eve?.withdrawRequest?.active ? "#f59e0b" : "#323e55"} strokeWidth={slashSummary.eveSlashed ? 2.5 : 1.5} />
              <text x="16" y="26" fontSize="11" fontWeight="700" fill={slashSummary.eveSlashed ? "#fca5a5" : "#94a3b8"}>DEPTH 1 · GUARANTOR</text>
              <text x="16" y="50" fontSize="17" fontWeight="700" fill="#e6ebf5">Eve</text>
              <text x="16" y="68" fontSize="10.5" fontFamily="monospace" fill="#8b97ad">{shortHex(ACCOUNTS.eve.address, 8, 6)}</text>
              <text x="16" y="92" fontSize="11.5" fontFamily="monospace" fill="#4ade80">
                Full: {nodes ? `${Number(nodes.eve.bondFormatted).toFixed(4)} ETH` : "—"}
              </text>
              <text x="16" y="110" fontSize="11.5" fontFamily="monospace" fill={nodes?.eve?.withdrawRequest?.active ? "#fbbf24" : "#cbd5e1"}>
                Avail: {nodes ? `${Number(nodes.eve.availableBondFormatted).toFixed(4)} ETH` : "—"}
              </text>
              {slashSummary.eveSlashed ? (
                <text x="16" y="132" fontSize="11.5" fontWeight="700" fontFamily="monospace" fill="#f87171">⚡ SLASH: -{slashSummary.eveTotal} ETH</text>
              ) : nodes?.eve?.withdrawRequest?.active ? (
                <text x="16" y="132" fontSize="10.5" fontFamily="monospace" fill="#fbbf24">⏳ Withdraw {nodes.eve.withdrawRequest.amountFormatted} ETH</text>
              ) : null}
            </g>

            <g transform="translate(680, 14)">
              <rect width="234" height="146" rx="14" fill={slashSummary.aliceSlashed ? "rgba(239,68,68,0.16)" : "#131824"} stroke={slashSummary.aliceSlashed ? "#ef4444" : nodes?.alice?.withdrawRequest?.active ? "#f59e0b" : "#a855f7"} strokeWidth={slashSummary.aliceSlashed ? 2.5 : 1.8} />
              <text x="16" y="24" fontSize="11" fontWeight="700" fill={slashSummary.aliceSlashed ? "#fca5a5" : "#d8b4fe"}>HOP 0 · PAYER</text>
              <text x="16" y="46" fontSize="17" fontWeight="700" fill="#e6ebf5">Alice</text>
              <text x="16" y="64" fontSize="10.5" fontFamily="monospace" fill="#8b97ad">{shortHex(ACCOUNTS.alice.address, 8, 6)}</text>
              <text x="16" y="86" fontSize="11.5" fontFamily="monospace" fill="#4ade80">
                Full: {nodes ? `${Number(nodes.alice.bondFormatted).toFixed(4)}` : "—"} · Avail: {nodes ? `${Number(nodes.alice.availableBondFormatted).toFixed(4)}` : "—"}
              </text>
              <text x="16" y="106" fontSize="12" fontWeight="700" fontFamily="monospace" fill="#d8b4fe">
                Coverage: {nodes ? `${Number(nodes.alice.coverageFormatted).toFixed(4)} ETH` : "—"}
              </text>
              {slashSummary.aliceSlashed ? (
                <text x="16" y="128" fontSize="11" fontWeight="700" fontFamily="monospace" fill="#f87171">⚡ SLASH: -{slashSummary.aliceTotal} ETH</text>
              ) : nodes?.alice?.withdrawRequest?.active ? (
                <text x="16" y="128" fontSize="10.5" fontFamily="monospace" fill="#fbbf24">⏳ Withdraw {nodes.alice.withdrawRequest.amountFormatted} ETH</text>
              ) : null}
            </g>

            <g transform="translate(680, 178)">
              <rect width="234" height="146" rx="14" fill={slashSummary.bobSlashed ? "rgba(239,68,68,0.16)" : "#131824"} stroke={slashSummary.bobSlashed ? "#ef4444" : nodes?.bob?.withdrawRequest?.active ? "#f59e0b" : "#22c55e"} strokeWidth={slashSummary.bobSlashed ? 2.5 : 1.8} />
              <text x="16" y="24" fontSize="11" fontWeight="700" fill={slashSummary.bobSlashed ? "#fca5a5" : "#86efac"}>HOP 1 · FORWARDER</text>
              <text x="16" y="46" fontSize="17" fontWeight="700" fill="#e6ebf5">Bob</text>
              <text x="16" y="64" fontSize="10.5" fontFamily="monospace" fill="#8b97ad">{shortHex(ACCOUNTS.bob.address, 8, 6)}</text>
              <text x="16" y="86" fontSize="11.5" fontFamily="monospace" fill="#4ade80">
                Full: {nodes ? `${Number(nodes.bob.bondFormatted).toFixed(4)}` : "—"} · Avail: {nodes ? `${Number(nodes.bob.availableBondFormatted).toFixed(4)}` : "—"}
              </text>
              <text x="16" y="106" fontSize="12" fontWeight="700" fontFamily="monospace" fill="#86efac">
                Coverage: {nodes ? `${Number(nodes.bob.coverageFormatted).toFixed(4)} ETH` : "—"}
              </text>
              {slashSummary.bobSlashed ? (
                <text x="16" y="128" fontSize="11" fontWeight="700" fontFamily="monospace" fill="#f87171">⚡ SLASH: -{slashSummary.bobTotal} ETH</text>
              ) : nodes?.bob?.withdrawRequest?.active ? (
                <text x="16" y="128" fontSize="10.5" fontFamily="monospace" fill="#fbbf24">⏳ Withdraw {nodes.bob.withdrawRequest.amountFormatted} ETH</text>
              ) : null}
            </g>
          </svg>
        </div>

        {statusMsg && (
          <div className={`alert alert-${statusMsg.type}`}>
            {statusMsg.text}{" "}
            {statusMsg.txHash && <TxLink hash={statusMsg.txHash} />}
          </div>
        )}
      </section>

      <div className="tab-grid">
        <section className="card">
          <div className="card-header">
            <div>
              <span className="pill pill-online">ONLINE · Bonds & Withdrawal Timelock</span>
              <h2>Bond Management (14-Day Timelock)</h2>
            </div>
          </div>

          <form
            className="subform"
            onSubmit={(e) => {
              e.preventDefault();
              runDeposit(bondActorId, bondAmount);
            }}
          >
            <div className="field-label">1. Deposit Bond (depositBond)</div>
            <div className="form-row">
              <select className="select" value={bondActorId} onChange={(e) => setBondActorId(e.target.value)}>
                {ALL_BOND_ACTORS.map((acc) => (
                  <option key={acc.id} value={acc.id}>{acc.name} ({acc.role})</option>
                ))}
              </select>
              <input type="text" className="input mono" value={bondAmount} onChange={(e) => setBondAmount(e.target.value)} placeholder="0.005" />
              <button type="submit" className="btn btn-secondary" disabled={busy !== ""}>
                {busy === "bond" ? "…" : "Deposit ETH"}
              </button>
            </div>
          </form>

          <div className="timelock-box" style={{ marginTop: 18 }}>
            <div className="timelock-header">
              <strong>2. Timelocked Bond Withdrawal (Alice / Bob / Eve / Frank)</strong>
            </div>

            <div className="form-row" style={{ marginTop: 8 }}>
              <select className="select" value={withdrawActorId} onChange={(e) => setWithdrawActorId(e.target.value)}>
                {ALL_BOND_ACTORS.map((acc) => (
                  <option key={acc.id} value={acc.id}>{acc.name}</option>
                ))}
              </select>
              <input type="text" className="input mono" value={withdrawAmount} onChange={(e) => setWithdrawAmount(e.target.value)} placeholder="0.01" />
            </div>

            {selectedWithdrawNode && (
              <div className="mono small muted" style={{ marginTop: 8 }}>
                Full (slashable):{" "}
                <strong className="accent-emerald">
                  {Number(selectedWithdrawNode.bondFormatted).toFixed(4)} ETH
                </strong>{" "}
                · Available:{" "}
                <strong>
                  {Number(selectedWithdrawNode.availableBondFormatted).toFixed(4)} ETH
                </strong>
                {selectedWithdrawReq?.active && (
                  <>
                    {" "}· Pending:{" "}
                    <span className="accent-amber">
                      {selectedWithdrawReq.amountFormatted} ETH (
                      {selectedWithdrawRemSec === 0
                        ? "ready to execute"
                        : `${formatDurationSec(selectedWithdrawRemSec)} left`}
                      )
                    </span>
                  </>
                )}
              </div>
            )}

            <div className="btn-row" style={{ marginTop: 10 }}>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => runRequestWithdraw(withdrawActorId, withdrawAmount)} disabled={busy !== ""}>
                Request Withdraw (14d)
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => runCancelWithdraw(withdrawActorId)} disabled={busy !== "" || !selectedWithdrawReq?.active}>
                Cancel
              </button>
              <button type="button" className="btn btn-primary btn-sm" onClick={() => runExecuteWithdraw(withdrawActorId)} disabled={busy !== "" || !selectedWithdrawReq?.active}>
                Execute After Timelock
              </button>
            </div>
          </div>
        </section>

        <section className="card">
          <div className="card-header">
            <div>
              <span className="pill pill-zk">ONLINE · Vouches & Reduction Timelock</span>
              <h2>Guarantor Vouches (Eve & Frank)</h2>
            </div>
          </div>

          <form
            className="subform"
            onSubmit={(e) => {
              e.preventDefault();
              runVouch(vouchFromId, ACCOUNTS[vouchToId].address, vouchAmount);
            }}
          >
            <div className="field-label">1. Set / Increase Vouch Limit (vouch)</div>
            <div className="form-row">
              <select
                className="select"
                value={vouchFromId}
                onChange={(e) => {
                  const nextFrom = e.target.value;
                  setVouchFromId(nextFrom);
                  if (nextFrom === vouchToId) {
                    const fb = BORROWER_OPTIONS.find((b) => b.id !== nextFrom);
                    if (fb) setVouchToId(fb.id);
                  }
                }}
              >
                {GUARANTOR_ACTORS.map((acc) => (
                  <option key={acc.id} value={acc.id}>From: {acc.name}</option>
                ))}
              </select>
              <select className="select" value={vouchToId} onChange={(e) => setVouchToId(e.target.value)}>
                {BORROWER_OPTIONS.filter((b) => b.id !== vouchFromId).map((acc) => (
                  <option key={acc.id} value={acc.id}>For: {acc.name}</option>
                ))}
              </select>
              <input type="text" className="input mono" value={vouchAmount} onChange={(e) => setVouchAmount(e.target.value)} placeholder="0.01" />
              <button type="submit" className="btn btn-primary" disabled={busy !== ""}>
                {busy === "vouch" ? "…" : "Vouch"}
              </button>
            </div>
          </form>

          <div className="timelock-box" style={{ marginTop: 18 }}>
            <div className="timelock-header">
              <strong>2. Timelocked Vouch Reduction (14 days)</strong>
            </div>

            <div className="form-row" style={{ marginTop: 8 }}>
              <select
                className="select"
                value={redFromId}
                onChange={(e) => {
                  const nextFrom = e.target.value;
                  setRedFromId(nextFrom);
                  if (nextFrom === redToId) {
                    const fb = BORROWER_OPTIONS.find((b) => b.id !== nextFrom);
                    if (fb) setRedToId(fb.id);
                  }
                }}
              >
                {GUARANTOR_ACTORS.map((acc) => (
                  <option key={acc.id} value={acc.id}>From: {acc.name}</option>
                ))}
              </select>
              <select className="select" value={redToId} onChange={(e) => setRedToId(e.target.value)}>
                {BORROWER_OPTIONS.filter((b) => b.id !== redFromId).map((acc) => (
                  <option key={acc.id} value={acc.id}>For: {acc.name}</option>
                ))}
              </select>
              <input type="text" className="input mono" value={redNewLimit} onChange={(e) => setRedNewLimit(e.target.value)} placeholder="0" style={{ maxWidth: 100 }} />
            </div>

            {selectedRedEdge && (
              <div className="mono small muted" style={{ marginTop: 8 }}>
                Full limit (slashable):{" "}
                <strong className="accent-emerald">
                  {Number(selectedRedEdge.formatted).toFixed(4)} ETH
                </strong>{" "}
                · Available (mints):{" "}
                <strong>
                  {Number(selectedRedEdge.availableFormatted).toFixed(4)} ETH
                </strong>
                {selectedRedReq?.active && (
                  <>
                    {" "}· Reducing to{" "}
                    <span className="accent-amber">
                      {selectedRedReq.newLimitFormatted} ETH (
                      {selectedRedRemSec === 0
                        ? "ready to finalize"
                        : `${formatDurationSec(selectedRedRemSec)} left`}
                      )
                    </span>
                  </>
                )}
              </div>
            )}

            <div className="btn-row" style={{ marginTop: 10 }}>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() =>
                  runRequestReduction(redFromId, ACCOUNTS[redToId].address, redNewLimit)
                }
                disabled={busy !== ""}
              >
                Request Reduction (14d)
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => runExecuteReduction(redFromId, ACCOUNTS[redToId].address)}
                disabled={busy !== "" || !selectedRedReq?.active}
              >
                Finalize After Timelock
              </button>
            </div>
          </div>
        </section>
      </div>

      <section className="card">
        <div className="card-header">
          <div>
            <span className="pill pill-danger">EVENTS · CascadeSlashStep</span>
            <h2>Cascade Slashing Feed ({slashSteps.length})</h2>
          </div>
        </div>

        {slashSteps.length === 0 ? (
          <div className="empty-state">
            No <code>CascadeSlashStep</code> events yet.
          </div>
        ) : (
          <div className="slash-feed">
            {slashSteps.map((step) => (
              <div key={step.key} className="slash-feed-item">
                <div className="cascade-step-row mono small">
                  <span className={`depth-badge depth-${step.depth}`}>
                    {depthBadgeLabel(step.depth)}
                  </span>
                  <strong>{step.accountName}</strong>
                  <span className="muted">({shortHex(step.slashedAccount, 6, 4)})</span>
                  <span className="accent-crimson" style={{ marginLeft: "auto", fontWeight: 700 }}>
                    -{step.amountFormatted} ETH
                  </span>
                </div>
                <div className="mono small muted" style={{ marginTop: 4 }}>
                  nullifier: {shortHex(step.nullifier, 10, 6)} · block #{step.blockNumber} ·{" "}
                  <TxLink hash={step.txHash} />
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
