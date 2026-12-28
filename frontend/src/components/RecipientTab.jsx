import { useMemo, useState } from "react";
import { ethers } from "ethers";
import { findAccountByAddress, shortHex } from "../lib/constants";
import {
  fetchEpochInfo,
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

function formatUnixSec(unixSec) {
  if (!Number.isFinite(Number(unixSec))) return "unknown";
  return new Date(Number(unixSec) * 1000).toLocaleString();
}

export default function RecipientTab({
  tabId = "charlie",
  account,
  networkConfig,
  offlineMode,
  epochInfo = null,
  epochParams = null,
  onEpochParamsChange = null,
  balances,
  onRefreshBalances,
  knownRootsCache,
  onKnownRootsChange,
  knownIdRootsCache,
  onKnownIdRootsChange,
  activeChallenge,
  onChallengeCreated,
  acceptedChecks = [],
  onAcceptedChecksChange = null,
  seenNullifiers = {},
  onSeenNullifiersChange = null,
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
  const noteValueEth =
    epochInfo?.noteValueEth ||
    epochParams?.noteValueEth ||
    networkConfig.noteValueEth;
  const [bobSubMode, setBobSubMode] = useState("receive");

  const [syncing, setSyncing] = useState(false);
  const [syncMsg, setSyncMsg] = useState(null);

  const [checkInput, setCheckInput] = useState("");
  const [showScanner, setShowScanner] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [verifyResult, setVerifyResult] = useState(null);
  const [verifyError, setVerifyError] = useState("");
  const [parsedCheck, setParsedCheck] = useState(null);

  const [selectedSavedId, setSelectedSavedId] = useState("");
  const [redeeming, setRedeeming] = useState(false);
  const [redeemResult, setRedeemResult] = useState(null);
  const [redeemError, setRedeemError] = useState("");

  const ownerNullifierKey = account.address.toLowerCase();
  const mySeenNullifiers = useMemo(
    () => seenNullifiers?.[ownerNullifierKey] || [],
    [seenNullifiers, ownerNullifierKey]
  );

  const mySavedChecks = useMemo(
    () =>
      (acceptedChecks || []).filter(
        (item) =>
          item.recipient?.toLowerCase() === ownerNullifierKey &&
          (!networkConfig.isLocalhost || item.tabId === tabId)
      ),
    [acceptedChecks, ownerNullifierKey, networkConfig.isLocalhost, tabId]
  );

  const pendingChecks = useMemo(
    () => mySavedChecks.filter((item) => item.status === "pending"),
    [mySavedChecks]
  );
  const settledChecks = useMemo(
    () => mySavedChecks.filter((item) => item.status !== "pending"),
    [mySavedChecks]
  );

  const selectedSavedCheck = useMemo(() => {
    if (selectedSavedId) {
      const exact = mySavedChecks.find((item) => item.id === selectedSavedId);
      if (exact) return exact;
    }
    return pendingChecks[0] || null;
  }, [mySavedChecks, pendingChecks, selectedSavedId]);

  const activeRedeemTarget = useMemo(() => {
    if (selectedSavedCheck && selectedSavedCheck.status === "pending") {
      return {
        savedId: selectedSavedCheck.id,
        check: selectedSavedCheck.check,
        verifyResult: selectedSavedCheck.verifyResult,
      };
    }
    if (parsedCheck && verifyResult?.allPassed) {
      return {
        savedId: null,
        check: parsedCheck,
        verifyResult,
      };
    }
    return null;
  }, [selectedSavedCheck, parsedCheck, verifyResult]);

  async function handleSyncRoots() {
    setSyncing(true);
    setSyncMsg(null);
    try {
      const [roots, idRoots, ep] = await Promise.all([
        syncKnownRootsFromChain(),
        syncKnownIdRootsFromChain(),
        fetchEpochInfo(),
      ]);
      const now = new Date().toISOString();
      onKnownRootsChange({ syncedAt: now, roots });
      onKnownIdRootsChange({ syncedAt: now, roots: idRoots });
      if (onEpochParamsChange && ep) {
        onEpochParamsChange({
          deployTime: ep.deployTime,
          epochDuration: ep.epochDuration,
          claimWindow: ep.claimWindow,
          withdrawDelay: ep.withdrawDelay,
          noteValueEth: ep.noteValueEth,
          blockTimestamp: ep.blockTimestamp,
          syncedAtLocalSec: Math.floor(Date.now() / 1000),
          syncedAt: now,
        });
      }
      setSyncMsg({
        type: "success",
        text: `Synced in chunks: ${roots.length} note roots, ${idRoots.length} identity roots, and epoch expiry parameters.`,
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
              epochParams,
              seenNullifiers: mySeenNullifiers,
              isLocalhost: networkConfig.isLocalhost,
            })
          : await verifyCheckOffline({
              check: checkObj,
              expectedRecipient: account.address,
              expectedNonce: activeChallenge?.nonce,
              cachedRoots: knownRootsCache.roots || [],
              epochParams,
              seenNullifiers: mySeenNullifiers,
              isLocalhost: networkConfig.isLocalhost,
            });
      setVerifyResult(result);

      if (result.allPassed) {
        const acceptedAt = new Date().toISOString();
        const challengeKey =
          result.kind === "chain"
            ? `${result.hopCommit}:${result.x1}`
            : result.x;
        const checkId = `${result.kind}:${result.nullifier}:${challengeKey}`;

        const savedEntry = {
          id: checkId,
          tabId,
          kind: result.kind,
          recipient: result.recipient,
          nullifier: result.nullifier,
          hopCommit: result.hopCommit || null,
          hop1Nullifier: result.hop1Nullifier || null,
          root: result.root,
          idRoot: result.idRoot || null,
          epoch: result.kind === "chain" ? result.noteEpoch : result.epoch,
          expiresAt: result.expiresAt,
          x: result.kind === "chain" ? result.x1 : result.x,
          x0: result.kind === "chain" ? result.x0 : null,
          nonce: result.kind === "chain" ? result.nonce1 : result.nonce,
          check: checkObj,
          verifyResult: result,
          acceptedAt,
          status: "pending",
          redeemSummary: null,
        };

        if (onAcceptedChecksChange) {
          onAcceptedChecksChange((prev) => [
            savedEntry,
            ...(prev || []).filter((item) => item.id !== checkId),
          ]);
        }

        if (onSeenNullifiersChange) {
          const nullifierRecord = {
            nullifier: result.nullifier,
            kind: result.kind,
            challenge: result.kind === "chain" ? result.x0 : result.x,
            hopCommit: result.hopCommit || null,
            hop1Nullifier: result.hop1Nullifier || null,
            hop1Challenge: result.kind === "chain" ? result.x1 : null,
            nonce: result.kind === "chain" ? result.nonce0 : result.nonce,
            nonce1: result.kind === "chain" ? result.nonce1 : null,
            recipient: result.recipient,
            acceptedAt,
          };
          onSeenNullifiersChange((prev) => ({
            ...(prev || {}),
            [ownerNullifierKey]: [
              nullifierRecord,
              ...(prev?.[ownerNullifierKey] || []),
            ],
          }));
        }

        setSelectedSavedId(checkId);
      }
    } catch (err) {
      setVerifyError(err?.message || String(err));
    } finally {
      setVerifying(false);
    }
  }

  function handleRemoveSavedCheck(id) {
    if (!onAcceptedChecksChange) return;
    onAcceptedChecksChange((prev) => (prev || []).filter((item) => item.id !== id));
    if (selectedSavedId === id) {
      setSelectedSavedId("");
    }
  }

  function handleClearSettledChecks() {
    if (!onAcceptedChecksChange) return;
    const settledIds = new Set(settledChecks.map((item) => item.id));
    onAcceptedChecksChange((prev) =>
      (prev || []).filter((item) => !settledIds.has(item.id))
    );
    if (settledIds.has(selectedSavedId)) {
      setSelectedSavedId("");
    }
  }

  async function handleRedeemOnline() {
    setRedeemError("");
    setRedeemResult(null);

    if (!activeRedeemTarget) {
      setRedeemError(
        "Verify a valid check offline or select a pending saved check from localStorage first."
      );
      return;
    }

    const { savedId, check: targetCheck, verifyResult: targetVerify } =
      activeRedeemTarget;

    setRedeeming(true);
    try {
      const contract = await getOfflineCashSignerContract(account.id);
      let tx;

      if (targetVerify.kind === "chain") {
        const [solHop0, solHop1] = await Promise.all([
          exportSolidityProof(targetCheck.hop0.proof, [
            targetVerify.root,
            targetVerify.nullifier,
            targetVerify.x0,
            targetVerify.y0,
          ]),
          exportSolidityProof(targetCheck.hop1.proof, [
            targetVerify.idRoot,
            targetVerify.hopCommit,
            targetVerify.x1,
            targetVerify.y1,
          ]),
        ]);

        const h0 = {
          root: BigInt(targetVerify.root),
          nullifier: BigInt(targetVerify.nullifier),
          hopCommit: BigInt(targetVerify.hopCommit),
          nonce0: BigInt(targetVerify.nonce0),
          y0: BigInt(targetVerify.y0),
          proof: { pA: solHop0.pA, pB: solHop0.pB, pC: solHop0.pC },
        };
        const h1 = {
          idRoot: BigInt(targetVerify.idRoot),
          recipient: targetVerify.recipient,
          nonce1: BigInt(targetVerify.nonce1),
          y1: BigInt(targetVerify.y1),
          proof: { pA: solHop1.pA, pB: solHop1.pB, pC: solHop1.pC },
        };

        tx = await contract.redeemChain(h0, h1);
      } else {
        const { pA, pB, pC } = await exportSolidityProof(targetCheck.proof, [
          targetVerify.root,
          targetVerify.nullifier,
          targetVerify.x,
          targetVerify.y,
        ]);

        tx = await contract.redeemNote(
          BigInt(targetVerify.root),
          BigInt(targetVerify.nullifier),
          targetVerify.recipient,
          BigInt(targetVerify.nonce),
          BigInt(targetVerify.y),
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

      let nextStatus = "redeemed";
      let serializableSummary = null;

      if (mainEvent?.name === "DoubleSpendSlashed") {
        nextStatus = "slashed";
        const cheaterAddr = mainEvent.args.cheater;
        const knownCheater = findAccountByAddress(cheaterAddr, account.address);
        const paidFormatted = ethers.formatEther(mainEvent.args.paidAmount);
        const shortfallFormatted = ethers.formatEther(mainEvent.args.shortfall);
        const forkHop = forkEvent ? Number(forkEvent.args.forkHop) : null;
        setRedeemResult({
          kind: "slashed",
          isChain: targetVerify.kind === "chain",
          forkHop,
          txHash: receipt.hash,
          root: targetVerify.root,
          nullifier: mainEvent.args.nullifier.toString(),
          cheater: cheaterAddr,
          cheaterLabel: knownCheater ? knownCheater.name : "Participant",
          recipient: mainEvent.args.recipient,
          paidFormatted,
          shortfallWei: mainEvent.args.shortfall,
          shortfallFormatted,
          cascadeSteps,
        });
        serializableSummary = {
          kind: "slashed",
          txHash: receipt.hash,
          forkHop,
          cheater: cheaterAddr,
          cheaterLabel: knownCheater ? knownCheater.name : "Participant",
          paidFormatted,
          shortfallFormatted,
          settledAt: new Date().toISOString(),
        };
      } else if (mainEvent?.name === "ChainRedeemed") {
        setRedeemResult({
          kind: "chainRedeemed",
          txHash: receipt.hash,
          root: targetVerify.root,
          idRoot: targetVerify.idRoot,
          hopCommit: mainEvent.args.hopCommit.toString(),
          nullifier: mainEvent.args.nullifier.toString(),
          recipient: mainEvent.args.recipient,
        });
        serializableSummary = {
          kind: "chainRedeemed",
          txHash: receipt.hash,
          paidFormatted: noteValueEth,
          settledAt: new Date().toISOString(),
        };
      } else {
        setRedeemResult({
          kind: "redeemed",
          txHash: receipt.hash,
          root: targetVerify.root,
          nullifier: mainEvent
            ? mainEvent.args.nullifier.toString()
            : targetVerify.nullifier,
          recipient: mainEvent ? mainEvent.args.recipient : targetVerify.recipient,
        });
        serializableSummary = {
          kind: "redeemed",
          txHash: receipt.hash,
          paidFormatted: noteValueEth,
          settledAt: new Date().toISOString(),
        };
      }

      if (savedId && onAcceptedChecksChange) {
        onAcceptedChecksChange((prev) =>
          (prev || []).map((item) =>
            item.id === savedId
              ? {
                  ...item,
                  status: nextStatus,
                  redeemSummary: serializableSummary,
                }
              : item
          )
        );
        setSelectedSavedId("");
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
            epochParams={epochParams}
            onEpochParamsChange={onEpochParamsChange}
            balances={balances}
            onRefreshBalances={onRefreshBalances}
            knownRootsCache={knownRootsCache}
            onKnownRootsChange={onKnownRootsChange}
            seenNullifiers={seenNullifiers}
            onSeenNullifiersChange={onSeenNullifiersChange}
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
              <div className="stat-tile">
                <div className="stat-label">Saved / Nullifier DB</div>
                <div className="stat-value mono">
                  {pendingChecks.length} pending · {mySeenNullifiers.length} seen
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
                          ? "✓ 2-HOP CHAIN VALID — saved to localStorage!"
                          : "✓ ANONYMOUS CHECK VALID — saved to localStorage!"
                        : verifyResult.nullifierCheck?.status === "double_spend"
                        ? "⚠ DOUBLE-SPEND ATTEMPT DETECTED ON THE SPOT!"
                        : verifyResult.nullifierCheck?.status === "replay"
                        ? "✕ DUPLICATE CHECK REJECTED (REPLAY)"
                        : verifyResult.isExpired
                        ? "✕ EXPIRED CHECK REJECTED"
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

                {verifyResult.nullifierCheck?.status === "double_spend" && (
                  <div className="alert alert-danger" style={{ margin: "10px 14px 0" }}>
                    <strong>On-the-spot Double-Spend Alert:</strong>{" "}
                    {verifyResult.nullifierCheck.message}
                    {verifyResult.nullifierCheck.conflictRecord && (
                      <div className="mono small" style={{ marginTop: 4 }}>
                        Previously accepted at{" "}
                        {new Date(
                          verifyResult.nullifierCheck.conflictRecord.acceptedAt
                        ).toLocaleString()}{" "}
                        · prior challenge:{" "}
                        {shortHex(
                          verifyResult.nullifierCheck.conflictRecord.hop1Challenge ||
                            verifyResult.nullifierCheck.conflictRecord.challenge,
                          10,
                          8
                        )}
                      </div>
                    )}
                  </div>
                )}

                {verifyResult.nullifierCheck?.status === "replay" && (
                  <div className="alert alert-warning" style={{ margin: "10px 14px 0" }}>
                    <strong>Replay Rejected:</strong>{" "}
                    {verifyResult.nullifierCheck.message}
                  </div>
                )}

                {verifyResult.isExpired && (
                  <div className="alert alert-danger" style={{ margin: "10px 14px 0" }}>
                    <strong>Expired Check Rejected:</strong> Epoch #
                    {verifyResult.kind === "chain"
                      ? verifyResult.noteEpoch
                      : verifyResult.epoch}{" "}
                    expired at {formatUnixSec(verifyResult.expiresAt)} and will
                    revert on-chain.{" "}
                    <span className="small">
                      (Offline expiry validation relies on your local device clock.)
                    </span>
                  </div>
                )}

                {verifyResult.rootInCache && !verifyResult.expiryKnown && (
                  <div className="alert alert-warning" style={{ margin: "10px 14px 0" }}>
                    Epoch expiry parameters are not cached locally yet. Re-sync
                    Merkle roots online to enable offline expiry validation.
                  </div>
                )}

                {verifyResult.kind === "chain" &&
                  verifyResult.rootInCache &&
                  verifyResult.idRootInCache &&
                  !verifyResult.epochMatch && (
                    <div className="alert alert-danger" style={{ margin: "10px 14px 0" }}>
                      <strong>Epoch Mismatch:</strong> Note root is from Epoch #
                      {verifyResult.noteEpoch}, while Identity root is from Epoch #
                      {verifyResult.idEpoch}. On-chain{" "}
                      <code>redeemChain</code> will revert with{" "}
                      <code>Epoch mismatch</code>.
                    </div>
                  )}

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
                        {(verifyResult.kind === "chain"
                          ? verifyResult.noteEpoch
                          : verifyResult.epoch) !== null
                          ? ` · Epoch #${
                              verifyResult.kind === "chain"
                                ? verifyResult.noteEpoch
                                : verifyResult.epoch
                            }`
                          : ""}
                      </div>
                    </div>
                  </li>

                  <li
                    className={
                      verifyResult.notExpired &&
                      (verifyResult.kind !== "chain" || verifyResult.epochMatch)
                        ? "check-ok"
                        : "check-fail"
                    }
                  >
                    <span>
                      {verifyResult.notExpired &&
                      (verifyResult.kind !== "chain" || verifyResult.epochMatch)
                        ? "✓"
                        : "✕"}
                    </span>
                    <div>
                      <strong>
                        3. Offline epoch expiry check{" "}
                        <span className="muted small">(uses local device clock)</span>
                      </strong>
                      <div className="small muted mono">
                        {!verifyResult.expiryKnown
                          ? "Missing cached epoch params — sync roots online"
                          : verifyResult.isExpired
                          ? `EXPIRED at ${formatUnixSec(verifyResult.expiresAt)}`
                          : verifyResult.kind === "chain" && !verifyResult.epochMatch
                          ? `EPOCH MISMATCH (Note #${verifyResult.noteEpoch} vs ID #${verifyResult.idEpoch})`
                          : `Valid until ${formatUnixSec(verifyResult.expiresAt)}`}
                      </div>
                    </div>
                  </li>

                  <li
                    className={
                      verifyResult.nullifierCheck?.ok ? "check-ok" : "check-fail"
                    }
                  >
                    <span>{verifyResult.nullifierCheck?.ok ? "✓" : "✕"}</span>
                    <div>
                      <strong>4. Local nullifier database (replay & double-spend check)</strong>
                      <div className="small muted mono">
                        {verifyResult.nullifierCheck?.ok
                          ? `Fresh nullifier (${shortHex(verifyResult.nullifier, 10, 6)})`
                          : verifyResult.nullifierCheck?.status === "double_spend"
                          ? `DOUBLE-SPEND CONFLICT (${verifyResult.nullifierCheck.subtype})`
                          : "REPLAY — already accepted locally"}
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
                          <strong>5. Identity root present in local ID cache</strong>
                          <div className="small muted mono">
                            idRoot = {shortHex(verifyResult.idRoot, 12, 8)}
                            {verifyResult.idEpoch !== null
                              ? ` · Epoch #${verifyResult.idEpoch}`
                              : ""}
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
                            6. Hop 0 · SpendVerifier ({verifyResult.hop0Ms} ms)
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
                            7. Hop 1 · HopVerifier ({verifyResult.hop1Ms} ms)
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
                          5. Groth16 verify ({verifyResult.verifyMs} ms)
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
                  {activeRedeemTarget?.verifyResult?.kind === "chain"
                    ? "Redeem 2-Hop Chain On-Chain (redeemChain)"
                    : "Redeem Check On-Chain (redeemNote)"}
                </h2>
              </div>
              {settledChecks.length > 0 && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={handleClearSettledChecks}
                >
                  Clear Settled ({settledChecks.length})
                </button>
              )}
            </div>

            {/* Persisted Accepted Checks Queue (survives offline page reloads) */}
            <div className="field">
              <div className="field-label-row">
                <label className="field-label">
                  Saved Accepted Checks (localStorage · {pendingChecks.length}{" "}
                  unredeemed)
                </label>
              </div>
              {mySavedChecks.length === 0 ? (
                <div className="empty-state">
                  Verified checks are saved automatically to{" "}
                  <code>localStorage</code> so reloading offline will not lose
                  unredeemed payments.
                </div>
              ) : (
                <div className="note-list">
                  {mySavedChecks.map((item) => {
                    const isSelected = selectedSavedCheck?.id === item.id;
                    const isPending = item.status === "pending";
                    const expiredNow =
                      item.expiresAt &&
                      Math.floor(Date.now() / 1000) > Number(item.expiresAt);
                    return (
                      <div
                        key={item.id}
                        className={`saved-check-row ${
                          isSelected ? "note-item-selected" : ""
                        }`}
                      >
                        <button
                          type="button"
                          className="saved-check-select"
                          onClick={() => {
                            setSelectedSavedId(item.id);
                            setRedeemError("");
                          }}
                        >
                          <div className="note-item-top">
                            <span className="mono">
                              {item.kind === "chain"
                                ? "2-Hop Chain"
                                : "Direct 1-Hop"}{" "}
                              · Ep. #{item.epoch ?? "?"} ·{" "}
                              {shortHex(item.nullifier, 8, 6)}
                            </span>
                            {isPending ? (
                              expiredNow ? (
                                <span className="pill pill-danger">
                                  Pending · EXPIRED
                                </span>
                              ) : (
                                <span className="pill pill-zk">
                                  Pending Settlement
                                </span>
                              )
                            ) : item.status === "slashed" ? (
                              <span className="pill pill-danger">
                                Slashed ({item.redeemSummary?.paidFormatted ?? "0"}{" "}
                                ETH)
                              </span>
                            ) : (
                              <span className="pill pill-online">Redeemed</span>
                            )}
                          </div>
                          <div className="note-item-meta muted small mono">
                            <span>
                              Accepted:{" "}
                              {new Date(item.acceptedAt).toLocaleTimeString()}
                            </span>
                            {item.expiresAt && isPending && (
                              <span>
                                Expires: {formatUnixSec(item.expiresAt)}
                              </span>
                            )}
                            {!isPending && item.redeemSummary?.txHash && (
                              <span>
                                tx: {shortHex(item.redeemSummary.txHash, 8, 6)}
                              </span>
                            )}
                          </div>
                        </button>
                        {!isPending && (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => handleRemoveSavedCheck(item.id)}
                            title="Remove settled check from list (nullifier stays in local DB)"
                          >
                            ✕
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {offlineMode && (
              <div className="alert alert-warning">
                Disable offline / Airplane Mode to submit settlement to{" "}
                {networkConfig.name}. Your accepted checks remain safely stored
                in <code>localStorage</code>.
              </div>
            )}

            <button
              type="button"
              className="btn btn-primary btn-full"
              onClick={handleRedeemOnline}
              disabled={
                offlineMode ||
                redeeming ||
                !activeRedeemTarget ||
                !networkConfig.deployed
              }
            >
              {redeeming
                ? "Submitting transaction on-chain…"
                : activeRedeemTarget?.verifyResult?.kind === "chain"
                ? `Redeem Saved Chain (${noteValueEth} ETH · redeemChain)`
                : `Redeem Saved Check (${noteValueEth} ETH · redeemNote)`}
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
