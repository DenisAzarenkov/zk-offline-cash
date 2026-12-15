import { useState } from "react";
import { ethers } from "ethers";
import { findAccountByAddress, shortHex } from "../lib/constants";
import {
  formatTxError,
  getOfflineCashSignerContract,
  syncKnownIdRootsFromChain,
  syncKnownRootsFromChain,
} from "../lib/rpc";
import {
  exportSolidityProof,
  randomNonce,
  verifyChainCheckOffline,
  verifyCheckOffline,
} from "../lib/zk";
import QrDisplay from "./QrDisplay";
import QrScannerModal from "./QrScannerModal";
import BobForwarderPanel from "./BobForwarderPanel";
import TxLink from "./TxLink";

function depthLabel(depth) {
  if (depth === 0) return "Depth 0 · Cheater";
  if (depth === 1) return "Depth 1 · Direct Guarantor";
  return "Depth 2 · Second-Degree Guarantor";
}

export default function RecipientTab({
  account,
  networkConfig,
  offlineMode,
  epochInfo = null,
  balances,
  onRefreshBalances,
  knownRootsCache,
  onKnownRootsChange,
  knownIdRootsCache,
  onKnownIdRootsChange,
  activeChallenge,
  onChallengeCreated,
  enableForwarder = false,
  bobIdentity = null,
  onBobIdentityChange = null,
  idTreeLeavesCache = null,
  onIdTreeLeavesChange = null,
  hopChallenges = [],
  onHopChallengesChange = null,
  hop0Inbox = [],
  onHop0InboxChange = null,
}) {
  const noteValueEth = epochInfo?.noteValueEth || networkConfig.noteValueEth;
  const [bobSubMode, setBobSubMode] = useState("receive");

  const [syncing, setSyncing] = useState(false);
  const [syncMsg, setSyncMsg] = useState(null);

  const [checkInput, setCheckInput] = useState("");
  const [showScanner, setShowScanner] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [verifyResult, setVerifyResult] = useState(null);
  const [verifyError, setVerifyError] = useState("");
  const [parsedCheck, setParsedCheck] = useState(null);

  const [redeeming, setRedeeming] = useState(false);
  const [redeemResult, setRedeemResult] = useState(null);
  const [redeemError, setRedeemError] = useState("");

  async function handleSyncRoots() {
    setSyncing(true);
    setSyncMsg(null);
    try {
      const [roots, idRoots] = await Promise.all([
        syncKnownRootsFromChain(),
        syncKnownIdRootsFromChain(),
      ]);
      const now = new Date().toISOString();
      onKnownRootsChange({ syncedAt: now, roots });
      onKnownIdRootsChange({ syncedAt: now, roots: idRoots });
      setSyncMsg({
        type: "success",
        text: `Synced in chunks: ${roots.length} note roots (knownRoots) and ${idRoots.length} identity roots (knownIdRoots).`,
      });
      await onRefreshBalances();
    } catch (err) {
      setSyncMsg({ type: "danger", text: formatTxError(err) });
    } finally {
      setSyncing(false);
    }
  }

  function handleGenerateChallenge() {
    const nonce = randomNonce();
    const challenge = {
      recipient: account.address,
      nonce,
    };
    onChallengeCreated(challenge);
    setVerifyResult(null);
    setRedeemResult(null);
    setRedeemError("");
  }

  async function runOfflineVerification(rawText) {
    setVerifyError("");
    setVerifyResult(null);
    setRedeemResult(null);
    setRedeemError("");

    const trimmed = (rawText ?? checkInput).trim();
    if (!trimmed) {
      setVerifyError(
        'Paste check JSON (direct or type: "chain") or scan a QR code.'
      );
      return;
    }

    let checkObj;
    try {
      checkObj = JSON.parse(trimmed);
    } catch (err) {
      setVerifyError(`Invalid check JSON: ${err?.message || err}`);
      return;
    }

    setParsedCheck(checkObj);
    setVerifying(true);
    try {
      const result =
        checkObj.type === "chain"
          ? await verifyChainCheckOffline({
              check: checkObj,
              expectedRecipient: account.address,
              expectedNonce: activeChallenge?.nonce,
              cachedRoots: knownRootsCache.roots || [],
              cachedIdRoots: knownIdRootsCache?.roots || [],
            })
          : await verifyCheckOffline({
              check: checkObj,
              expectedRecipient: account.address,
              expectedNonce: activeChallenge?.nonce,
              cachedRoots: knownRootsCache.roots || [],
            });
      setVerifyResult(result);
    } catch (err) {
      setVerifyError(err?.message || String(err));
    } finally {
      setVerifying(false);
    }
  }

  async function handleRedeemOnline() {
    setRedeemError("");
    setRedeemResult(null);

    if (!parsedCheck || !verifyResult) {
      setRedeemError("Verify the incoming check in the offline panel first.");
      return;
    }

    setRedeeming(true);
    try {
      const contract = await getOfflineCashSignerContract(account.id);
      let tx;

      if (verifyResult.kind === "chain") {
        const [solHop0, solHop1] = await Promise.all([
          exportSolidityProof(parsedCheck.hop0.proof, [
            verifyResult.root,
            verifyResult.nullifier,
            verifyResult.x0,
            verifyResult.y0,
          ]),
          exportSolidityProof(parsedCheck.hop1.proof, [
            verifyResult.idRoot,
            verifyResult.hopCommit,
            verifyResult.x1,
            verifyResult.y1,
          ]),
        ]);

        const h0 = {
          root: BigInt(verifyResult.root),
          nullifier: BigInt(verifyResult.nullifier),
          hopCommit: BigInt(verifyResult.hopCommit),
          nonce0: BigInt(verifyResult.nonce0),
          y0: BigInt(verifyResult.y0),
          proof: { pA: solHop0.pA, pB: solHop0.pB, pC: solHop0.pC },
        };
        const h1 = {
          idRoot: BigInt(verifyResult.idRoot),
          recipient: verifyResult.recipient,
          nonce1: BigInt(verifyResult.nonce1),
          y1: BigInt(verifyResult.y1),
          proof: { pA: solHop1.pA, pB: solHop1.pB, pC: solHop1.pC },
        };

        tx = await contract.redeemChain(h0, h1);
      } else {
        const { pA, pB, pC } = await exportSolidityProof(parsedCheck.proof, [
          verifyResult.root,
          verifyResult.nullifier,
          verifyResult.x,
          verifyResult.y,
        ]);

        tx = await contract.redeemNote(
          BigInt(verifyResult.root),
          BigInt(verifyResult.nullifier),
          verifyResult.recipient,
          BigInt(verifyResult.nonce),
          BigInt(verifyResult.y),
          pA,
          pB,
          pC
        );
      }

      const receipt = await tx.wait();

      let mainEvent = null;
      let forkEvent = null;
      const cascadeSteps = [];

      for (const log of receipt.logs) {
        try {
          const decoded = contract.interface.parseLog(log);
          if (!decoded) continue;
          if (decoded.name === "CascadeSlashStep") {
            const acc = findAccountByAddress(
              decoded.args.slashedAccount,
              account.address
            );
            cascadeSteps.push({
              slashedAccount: decoded.args.slashedAccount,
              accountName: acc ? acc.name : "Participant",
              depth: Number(decoded.args.depth),
              amountWei: decoded.args.amount,
              amountFormatted: ethers.formatEther(decoded.args.amount),
            });
          } else if (decoded.name === "ChainForkDetected") {
            forkEvent = decoded;
          } else if (
            decoded.name === "Redeemed" ||
            decoded.name === "ChainRedeemed" ||
            decoded.name === "DoubleSpendSlashed"
          ) {
            mainEvent = decoded;
          }
        } catch {
          // ignore
        }
      }

      if (mainEvent?.name === "DoubleSpendSlashed") {
        const cheaterAddr = mainEvent.args.cheater;
        const knownCheater = findAccountByAddress(cheaterAddr, account.address);
        setRedeemResult({
          kind: "slashed",
          isChain: verifyResult.kind === "chain",
          forkHop: forkEvent ? Number(forkEvent.args.forkHop) : null,
          txHash: receipt.hash,
          root: verifyResult.root,
          nullifier: mainEvent.args.nullifier.toString(),
          cheater: cheaterAddr,
          cheaterLabel: knownCheater ? knownCheater.name : "Participant",
          recipient: mainEvent.args.recipient,
          paidFormatted: ethers.formatEther(mainEvent.args.paidAmount),
          shortfallWei: mainEvent.args.shortfall,
          shortfallFormatted: ethers.formatEther(mainEvent.args.shortfall),
          cascadeSteps,
        });
      } else if (mainEvent?.name === "ChainRedeemed") {
        setRedeemResult({
          kind: "chainRedeemed",
          txHash: receipt.hash,
          root: verifyResult.root,
          idRoot: verifyResult.idRoot,
          hopCommit: mainEvent.args.hopCommit.toString(),
          nullifier: mainEvent.args.nullifier.toString(),
          recipient: mainEvent.args.recipient,
        });
      } else {
        setRedeemResult({
          kind: "redeemed",
          txHash: receipt.hash,
          root: verifyResult.root,
          nullifier: mainEvent
            ? mainEvent.args.nullifier.toString()
            : verifyResult.nullifier,
          recipient: mainEvent ? mainEvent.args.recipient : verifyResult.recipient,
        });
      }

      await onRefreshBalances();
    } catch (err) {
      setRedeemError(formatTxError(err));
    } finally {
      setRedeeming(false);
    }
  }

  return (
    <div className="stack">
      {enableForwarder && (
        <div className="submode-bar">
          <button
            type="button"
            className={`submode-btn ${bobSubMode === "receive" ? "submode-btn-active" : ""}`}
            onClick={() => setBobSubMode("receive")}
          >
            Direct Receive & Redeem
          </button>
          <button
            type="button"
            className={`submode-btn ${bobSubMode === "forward" ? "submode-btn-active" : ""}`}
            onClick={() => setBobSubMode("forward")}
          >
            🔁 Offline Forwarding (Hop 1)
          </button>
        </div>
      )}

      {enableForwarder && (
        <div style={{ display: bobSubMode === "forward" ? "block" : "none" }}>
          <BobForwarderPanel
            account={account}
            networkConfig={networkConfig}
            offlineMode={offlineMode}
            epochInfo={epochInfo}
            balances={balances}
            onRefreshBalances={onRefreshBalances}
            knownRootsCache={knownRootsCache}
            onKnownRootsChange={onKnownRootsChange}
            bobIdentity={bobIdentity}
            onBobIdentityChange={onBobIdentityChange}
            idTreeLeavesCache={idTreeLeavesCache}
            onIdTreeLeavesChange={onIdTreeLeavesChange}
            hopChallenges={hopChallenges}
            onHopChallengesChange={onHopChallengesChange}
            hop0Inbox={hop0Inbox}
            onHop0InboxChange={onHop0InboxChange}
          />
        </div>
      )}

      <div
        className="tab-grid"
        style={{
          display: !enableForwarder || bobSubMode === "receive" ? "grid" : "none",
        }}
      >
        {/* LEFT COLUMN */}
        <div className="stack">
          <section className="card">
            <div className="card-header">
              <div>
                <span className="pill pill-online">
                  ONLINE · Root Cache ({noteValueEth} ETH)
                </span>
                <h2>
                  {account.name} ({account.role})
                </h2>
                <div className="mono muted small">{account.address}</div>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={onRefreshBalances}
                disabled={offlineMode}
              >
                ↻
              </button>
            </div>

            <div className="stats-row">
              <div className="stat-tile">
                <div className="stat-label">ETH Balance</div>
                <div className="stat-value mono accent-emerald">
                  {balances
                    ? `${Number(balances.ethFormatted).toFixed(5)} ETH`
                    : "—"}
                </div>
              </div>
              <div className="stat-tile">
                <div className="stat-label">Note Roots (knownRoots)</div>
                <div className="stat-value mono accent-zk">
                  {knownRootsCache.roots?.length || 0}
                </div>
              </div>
              <div className="stat-tile">
                <div className="stat-label">Identity Roots (knownIdRoots)</div>
                <div className="stat-value mono">
                  {knownIdRootsCache?.roots?.length || 0}
                </div>
              </div>
            </div>

            <button
              type="button"
              className="btn btn-secondary btn-full"
              onClick={handleSyncRoots}
              disabled={syncing || !networkConfig.deployed}
            >
              {syncing
                ? "Syncing in chunks…"
                : "Sync Merkle Root Cache (Online)"}
            </button>

            {knownRootsCache.syncedAt && (
              <div className="muted small" style={{ marginTop: 8 }}>
                Last synced:{" "}
                {new Date(knownRootsCache.syncedAt).toLocaleTimeString()}
              </div>
            )}

            {syncMsg && (
              <div className={`alert alert-${syncMsg.type}`}>{syncMsg.text}</div>
            )}
          </section>

          <section className="card card-offline">
            <div className="card-header">
              <div>
                <span className="pill pill-zk">100% OFFLINE · Challenge</span>
                <h2>Create Challenge (QR)</h2>
                <div className="muted small">
                  Works for both direct checks and Hop-1 forwarding
                </div>
              </div>
            </div>

            <button
              type="button"
              className="btn btn-zk btn-full"
              onClick={handleGenerateChallenge}
            >
              Generate Fresh Challenge (QR)
            </button>

            {activeChallenge && (
              <QrDisplay
                title={`Challenge from ${account.name}`}
                subtitle={`nonce: ${shortHex(activeChallenge.nonce, 10, 8)}`}
                payload={activeChallenge}
                level="M"
                size={220}
                badge="0 RPC"
              />
            )}
          </section>
        </div>

        {/* RIGHT COLUMN */}
        <div className="stack">
          <section className="card card-offline">
            <div className="card-header">
              <div>
                <span className="pill pill-zk">
                  100% OFFLINE · WASM Verify (Direct / Chain)
                </span>
                <h2>Verify Incoming Check</h2>
                <div className="muted small">
                  Supports static and multi-frame animated QR (ZKC) with 0 RPC
                </div>
              </div>
            </div>

            <div className="field">
              <div className="field-label-row">
                <label className="field-label">Incoming Check (JSON / QR)</label>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setShowScanner(true)}
                >
                  📷 Scan QR
                </button>
              </div>
              <textarea
                className="textarea mono"
                rows={4}
                placeholder='Paste a direct check or a 2-hop chain check {"type":"chain","hop0":{...},"hop1":{...}}'
                value={checkInput}
                onChange={(e) => setCheckInput(e.target.value)}
              />
            </div>

            <button
              type="button"
              className="btn btn-zk btn-full"
              onClick={() => runOfflineVerification()}
              disabled={verifying || !checkInput.trim()}
            >
              {verifying
                ? "Running WASM Groth16 verify…"
                : "Verify Check Offline (WASM)"}
            </button>

            {verifyError && (
              <div className="alert alert-danger">{verifyError}</div>
            )}

            {verifyResult && (
              <div className="verify-panel">
                <div
                  className={`verify-banner ${
                    verifyResult.allPassed
                      ? "verify-banner-ok"
                      : "verify-banner-fail"
                  }`}
                >
                  <div>
                    <strong>
                      {verifyResult.allPassed
                        ? verifyResult.kind === "chain"
                          ? "✓ 2-HOP CHAIN VALID (Hop 0 + Hop 1)!"
                          : "✓ ANONYMOUS CHECK VALID — safe to accept offline!"
                        : "✕ VERIFICATION FAILED"}
                    </strong>
                    <div className="small muted">
                      {verifyResult.kind === "chain"
                        ? `WASM verify: Hop 0 = ${verifyResult.hop0Ms} ms, Hop 1 = ${verifyResult.hop1Ms} ms (total ${verifyResult.verifyMs} ms · 0 RPC)`
                        : `WASM Groth16 verify: ${verifyResult.verifyMs} ms · 0 RPC`}
                    </div>
                  </div>
                  <span className="pill pill-zk">{verifyResult.verifyMs} ms</span>
                </div>

                <ul className="checklist">
                  <li
                    className={
                      verifyResult.recipientMatch && verifyResult.nonceMatch
                        ? "check-ok"
                        : "check-fail"
                    }
                  >
                    <span>
                      {verifyResult.recipientMatch && verifyResult.nonceMatch
                        ? "✓"
                        : "✕"}
                    </span>
                    <div>
                      <strong>1. Recipient & nonce match</strong>
                      <div className="small muted mono">
                        recipient:{" "}
                        {verifyResult.recipientMatch ? "matched" : "WRONG ADDRESS"} ·{" "}
                        nonce:{" "}
                        {!verifyResult.hasExpectedNonce
                          ? "no challenge generated yet"
                          : verifyResult.nonceMatch
                          ? "matched"
                          : "MISMATCH"}
                      </div>
                    </div>
                  </li>

                  <li
                    className={
                      verifyResult.rootInCache ? "check-ok" : "check-fail"
                    }
                  >
                    <span>{verifyResult.rootInCache ? "✓" : "✕"}</span>
                    <div>
                      <strong>2. Note root present in local root cache</strong>
                      <div className="small muted mono">
                        root = {shortHex(verifyResult.root, 12, 8)}
                      </div>
                    </div>
                  </li>

                  {verifyResult.kind === "chain" ? (
                    <>
                      <li
                        className={
                          verifyResult.idRootInCache ? "check-ok" : "check-fail"
                        }
                      >
                        <span>{verifyResult.idRootInCache ? "✓" : "✕"}</span>
                        <div>
                          <strong>3. Identity root present in local ID cache</strong>
                          <div className="small muted mono">
                            idRoot = {shortHex(verifyResult.idRoot, 12, 8)}
                          </div>
                        </div>
                      </li>
                      <li
                        className={
                          verifyResult.hop0Valid ? "check-ok" : "check-fail"
                        }
                      >
                        <span>{verifyResult.hop0Valid ? "✓" : "✕"}</span>
                        <div>
                          <strong>
                            4. Hop 0 · SpendVerifier ({verifyResult.hop0Ms} ms)
                          </strong>
                        </div>
                      </li>
                      <li
                        className={
                          verifyResult.hop1Valid ? "check-ok" : "check-fail"
                        }
                      >
                        <span>{verifyResult.hop1Valid ? "✓" : "✕"}</span>
                        <div>
                          <strong>
                            5. Hop 1 · HopVerifier ({verifyResult.hop1Ms} ms)
                          </strong>
                        </div>
                      </li>
                    </>
                  ) : (
                    <li
                      className={
                        verifyResult.proofValid ? "check-ok" : "check-fail"
                      }
                    >
                      <span>{verifyResult.proofValid ? "✓" : "✕"}</span>
                      <div>
                        <strong>
                          3. Groth16 verify ({verifyResult.verifyMs} ms)
                        </strong>
                      </div>
                    </li>
                  )}
                </ul>
              </div>
            )}
          </section>

          <section className="card">
            <div className="card-header">
              <div>
                <span className="pill pill-online">
                  ONLINE · Settlement ({noteValueEth} ETH)
                </span>
                <h2>
                  {verifyResult?.kind === "chain"
                    ? "Redeem 2-Hop Chain On-Chain (redeemChain)"
                    : "Redeem Check On-Chain (redeemNote)"}
                </h2>
              </div>
            </div>

            {offlineMode && (
              <div className="alert alert-warning">
                Disable offline / Airplane Mode to submit settlement to{" "}
                {networkConfig.name}.
              </div>
            )}

            <button
              type="button"
              className="btn btn-primary btn-full"
              onClick={handleRedeemOnline}
              disabled={
                offlineMode ||
                redeeming ||
                !verifyResult ||
                !networkConfig.deployed
              }
            >
              {redeeming
                ? "Submitting transaction on-chain…"
                : verifyResult?.kind === "chain"
                ? `Redeem Chain (${noteValueEth} ETH · redeemChain)`
                : `Redeem Check (${noteValueEth} ETH · redeemNote)`}
            </button>

            {redeemError && (
              <div className="alert alert-danger">{redeemError}</div>
            )}

            {redeemResult?.kind === "chainRedeemed" && (
              <div className="anon-card">
                <div className="anon-header">
                  <span className="pill pill-online">
                    ANONYMOUS 2-HOP CHAIN · BOTH ALICE & BOB HIDDEN
                  </span>
                  <h3>Chain Redeemed Anonymously (+{noteValueEth} ETH)</h3>
                </div>
                <div className="slash-grid">
                  <div className="anon-item">
                    <span className="stat-label">Payout / Transaction</span>
                    <span className="mono small">
                      +{noteValueEth} ETH → {account.name} ·{" "}
                      <TxLink hash={redeemResult.txHash} />
                    </span>
                  </div>
                </div>
              </div>
            )}

            {redeemResult?.kind === "redeemed" && (
              <div className="anon-card">
                <div className="anon-header">
                  <span className="pill pill-online">
                    ANONYMOUS REDEMPTION · PAYER HIDDEN
                  </span>
                  <h3>Note Redeemed Anonymously (+{noteValueEth} ETH)</h3>
                </div>
                <div className="slash-grid">
                  <div className="anon-item">
                    <span className="stat-label">Payout / Transaction</span>
                    <span className="mono small">
                      +{noteValueEth} ETH → {account.name} ·{" "}
                      <TxLink hash={redeemResult.txHash} />
                    </span>
                  </div>
                </div>
              </div>
            )}

            {redeemResult?.kind === "slashed" && (
              <div className="slash-card">
                <div className="slash-header">
                  <div className="btn-row" style={{ gap: 6 }}>
                    {redeemResult.forkHop === 0 && (
                      <span className="pill pill-danger">
                        FORK AT HOP 0 (Cheater: {redeemResult.cheaterLabel})
                      </span>
                    )}
                    {redeemResult.forkHop === 1 && (
                      <span className="pill pill-danger">
                        FORK AT HOP 1 (Cheater: {redeemResult.cheaterLabel} · Hop 0 stays hidden!)
                      </span>
                    )}
                    {redeemResult.forkHop === null && (
                      <span className="pill pill-danger">CASCADE SLASHING</span>
                    )}
                  </div>
                  <h3>DoubleSpendSlashed — Cheater Recovered!</h3>
                </div>

                <div className="slash-grid">
                  <div className="slash-item">
                    <span className="stat-label">Recovered Cheater</span>
                    <span className="mono slash-cheater">
                      {redeemResult.cheaterLabel} · {redeemResult.cheater}
                    </span>
                  </div>
                  <div className="slash-item">
                    <span className="stat-label">Compensation / Shortfall</span>
                    <div className="mono small" style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
                      <span className="accent-emerald">
                        Paid: +{redeemResult.paidFormatted} ETH
                      </span>
                      <span
                        className={
                          redeemResult.shortfallWei === 0n
                            ? "accent-emerald"
                            : "accent-crimson"
                        }
                      >
                        Shortfall: {redeemResult.shortfallFormatted} ETH
                      </span>
                    </div>
                  </div>
                  <div className="slash-item">
                    <span className="stat-label">CascadeSlashStep Breakdown</span>
                    <div className="cascade-steps-list">
                      {redeemResult.cascadeSteps.map((step, i) => (
                        <div key={i} className="cascade-step-row mono small">
                          <span className={`depth-badge depth-${step.depth}`}>
                            {depthLabel(step.depth)}
                          </span>
                          <span>
                            {step.accountName} ({shortHex(step.slashedAccount, 6, 4)})
                          </span>
                          <span
                            className="accent-crimson"
                            style={{ marginLeft: "auto", fontWeight: 700 }}
                          >
                            -{step.amountFormatted} ETH
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                  <div className="slash-item">
                    <span className="stat-label">Transaction</span>
                    <span className="mono small">
                      <TxLink hash={redeemResult.txHash} />
                    </span>
                  </div>
                </div>
              </div>
            )}
          </section>
        </div>
      </div>

      {showScanner && (
        <QrScannerModal
          title="Scan Check QR"
          onScan={(text) => {
            setCheckInput(text);
            runOfflineVerification(text);
          }}
          onClose={() => setShowScanner(false)}
        />
      )}
    </div>
  );
}
