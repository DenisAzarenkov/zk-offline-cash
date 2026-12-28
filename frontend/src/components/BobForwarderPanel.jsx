import { useMemo, useState } from "react";
import { ethers } from "ethers";
import {
  MAX_LEAVES,
  MERKLE_DEPTH,
  findAccountByAddress,
  shortHex,
} from "../lib/constants";
import {
  fetchEpochInfo,
  formatTxError,
  getOfflineCashSignerContract,
  syncIdTreeLeavesFromChain,
  syncKnownRootsFromChain,
} from "../lib/rpc";
import {
  addressToField,
  computeChallengeX,
  computeCommitment,
  computeY,
  generateHopProofInBrowser,
  generateIdentityProofInBrowser,
  getMerkleProof,
  randomFieldElement,
  randomNonce,
  verifyHop0CheckOffline,
} from "../lib/zk";
import QrDisplay from "./QrDisplay";
import QrScannerModal from "./QrScannerModal";
import TxLink from "./TxLink";

function formatUnixSec(unixSec) {
  if (!Number.isFinite(Number(unixSec))) return "unknown";
  return new Date(Number(unixSec) * 1000).toLocaleString();
}

export default function BobForwarderPanel({
  account,
  networkConfig,
  offlineMode,
  epochInfo,
  epochParams = null,
  onEpochParamsChange = null,
  balances,
  onRefreshBalances,
  knownRootsCache,
  onKnownRootsChange,
  seenNullifiers = {},
  onSeenNullifiersChange = null,
  bobIdentity,
  onBobIdentityChange,
  idTreeLeavesCache,
  onIdTreeLeavesChange,
  hopChallenges,
  onHopChallengesChange,
  hop0Inbox,
  onHop0InboxChange,
}) {
  const noteValueEth =
    epochInfo?.noteValueEth ||
    epochParams?.noteValueEth ||
    networkConfig.noteValueEth;
  const ownerNullifierKey = account.address.toLowerCase();
  const mySeenNullifiers = useMemo(
    () => seenNullifiers?.[ownerNullifierKey] || [],
    [seenNullifiers, ownerNullifierKey]
  );

  const [busyOnline, setBusyOnline] = useState("");
  const [onlineMsg, setOnlineMsg] = useState(null);

  const [activeHopChallenge, setActiveHopChallenge] = useState(
    () => hopChallenges[0] || null
  );
  const [hop0Input, setHop0Input] = useState("");
  const [verifyingHop0, setVerifyingHop0] = useState(false);
  const [hop0VerifyRes, setHop0VerifyRes] = useState(null);
  const [hop0Error, setHop0Error] = useState("");

  const [selectedInboxKey, setSelectedInboxKey] = useState(
    () => hop0Inbox[0]?.id || ""
  );
  const [nextRecipientChallenge, setNextRecipientChallenge] = useState("");
  const [forwarding, setForwarding] = useState(false);
  const [forwardMsg, setForwardMsg] = useState(null);
  const [chainResult, setChainResult] = useState(null);
  const [scannerTarget, setScannerTarget] = useState(null);

  const currentEpoch = epochInfo?.currentEpoch ?? 0;
  const currentEpochIdCount =
    idTreeLeavesCache?.byEpoch?.[currentEpoch]?.length || 0;

  const selectedInboxItem = useMemo(
    () => hop0Inbox.find((item) => item.id === selectedInboxKey) || hop0Inbox[0] || null,
    [hop0Inbox, selectedInboxKey]
  );

  const parsedNextChallenge = useMemo(() => {
    const trimmed = nextRecipientChallenge.trim();
    if (!trimmed) return { ok: false, empty: true };
    try {
      const obj = JSON.parse(trimmed);
      if (!obj.recipient || obj.nonce === undefined || obj.nonce === null) {
        return {
          ok: false,
          error: 'Final recipient challenge must include "recipient" and "nonce".',
        };
      }
      const normalized = ethers.getAddress(obj.recipient);
      const nonceStr = BigInt(obj.nonce).toString();
      const known = findAccountByAddress(normalized, account.address);
      return {
        ok: true,
        recipient: normalized,
        nonce1: nonceStr,
        recipientLabel: known ? `${known.name} (${known.role})` : "Recipient",
      };
    } catch (err) {
      return {
        ok: false,
        error: `Invalid challenge JSON: ${err?.message || err}`,
      };
    }
  }, [nextRecipientChallenge, account.address]);

  async function handleRegisterIdentity() {
    setBusyOnline("register");
    setOnlineMsg(null);
    try {
      const contract = await getOfflineCashSignerContract(account.id);
      const [liveEpochBn, liveNoteVal] = await Promise.all([
        contract.currentEpoch(),
        contract.NOTE_VALUE(),
      ]);
      const liveEpoch = Number(liveEpochBn);

      const currentCoverage = await contract.getEffectiveCoverage(account.address);
      if (currentCoverage < liveNoteVal) {
        setOnlineMsg({
          type: "info",
          text: `Available coverage ${ethers.formatEther(currentCoverage)} ETH < ${ethers.formatEther(liveNoteVal)} ETH. Depositing ${ethers.formatEther(liveNoteVal)} ETH bond…`,
        });
        const bondTx = await contract.depositBond({ value: liveNoteVal });
        await bondTx.wait();
      }

      const idSecret = randomFieldElement();
      const idSalt = randomFieldElement();
      const b1 = addressToField(account.address);
      const idCommit = computeCommitment(idSecret, idSalt, b1);

      setOnlineMsg({
        type: "info",
        text: "Generating Groth16 idProof (mint_final.zkey) in browser…",
      });

      const { solidity, elapsedMs } = await generateIdentityProofInBrowser({
        idSecret,
        idSalt,
        b1,
        idCommit,
      });

      setOnlineMsg({
        type: "info",
        text: `idProof ready in ${elapsedMs} ms. Registering forwarder ID in Epoch #${liveEpoch}…`,
      });

      const tx = await contract.registerIdentity(
        idCommit,
        solidity.pA,
        solidity.pB,
        solidity.pC
      );
      const receipt = await tx.wait();

      let leafIndex = null;
      let newIdRoot = null;
      let regEpoch = liveEpoch;
      for (const log of receipt.logs) {
        try {
          const parsed = contract.interface.parseLog(log);
          if (parsed && parsed.name === "IdentityRegistered") {
            leafIndex = Number(parsed.args.leafIndex);
            newIdRoot = parsed.args.newIdRoot.toString();
            regEpoch = Number(parsed.args.epoch);
            break;
          }
        } catch {
          // ignore
        }
      }

      const [idTreeRes, noteRoots, ep] = await Promise.all([
        syncIdTreeLeavesFromChain(),
        syncKnownRootsFromChain(),
        fetchEpochInfo(),
      ]);

      const now = new Date().toISOString();
      onIdTreeLeavesChange({
        syncedAt: now,
        byEpoch: idTreeRes.byEpoch,
      });
      onKnownRootsChange({
        syncedAt: now,
        roots: noteRoots,
      });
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

      const epochIdLeaves = idTreeRes.byEpoch[regEpoch] || [];
      const resolvedLeafIndex =
        leafIndex !== null
          ? leafIndex
          : epochIdLeaves.findIndex((item) => item.idCommit === idCommit.toString());

      const identityData = {
        idSecret: idSecret.toString(),
        idSalt: idSalt.toString(),
        b1: b1.toString(),
        idCommit: idCommit.toString(),
        leafIndex: resolvedLeafIndex,
        epoch: regEpoch,
        newIdRoot,
        txHash: receipt.hash,
        registeredAt: new Date().toISOString(),
      };
      onBobIdentityChange(identityData);

      setOnlineMsg({
        type: "success",
        text: `Anonymous ID registered in Epoch #${regEpoch} (leaf #${resolvedLeafIndex})! idProof: ${elapsedMs} ms.`,
        txHash: receipt.hash,
      });
      await onRefreshBalances();
    } catch (err) {
      setOnlineMsg({ type: "danger", text: formatTxError(err) });
    } finally {
      setBusyOnline("");
    }
  }

  async function handleSyncIdTree() {
    setBusyOnline("sync");
    setOnlineMsg(null);
    try {
      const [idTreeRes, noteRoots, ep] = await Promise.all([
        syncIdTreeLeavesFromChain(),
        syncKnownRootsFromChain(),
        fetchEpochInfo(),
      ]);
      const now = new Date().toISOString();
      onIdTreeLeavesChange({
        syncedAt: now,
        byEpoch: idTreeRes.byEpoch,
      });
      onKnownRootsChange({
        syncedAt: now,
        roots: noteRoots,
      });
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
      setOnlineMsg({
        type: "success",
        text: `Synced: ${idTreeRes.totalCount} identity leaves across epochs (Epoch #${currentEpoch}: ${idTreeRes.byEpoch[currentEpoch]?.length || 0}) and ${noteRoots.length} note roots.`,
      });
      await onRefreshBalances();
    } catch (err) {
      setOnlineMsg({ type: "danger", text: formatTxError(err) });
    } finally {
      setBusyOnline("");
    }
  }

  function handleCreateHop0Challenge() {
    setHop0Error("");
    setHop0VerifyRes(null);

    const b1 = addressToField(account.address);
    const hopSalt = randomFieldElement();
    const a1 = randomFieldElement();
    const hopCommit = computeCommitment(hopSalt, a1, b1);
    const nonce0 = randomNonce();

    const record = {
      hopCommit: hopCommit.toString(),
      hopSalt: hopSalt.toString(),
      a1: a1.toString(),
      b1: b1.toString(),
      nonce0,
      createdAt: new Date().toISOString(),
    };

    const nextList = [record, ...hopChallenges];
    onHopChallengesChange(nextList);
    setActiveHopChallenge(record);
  }

  async function handleVerifyIncomingHop0(rawText) {
    setHop0Error("");
    setHop0VerifyRes(null);

    const trimmed = (rawText ?? hop0Input).trim();
    if (!trimmed) {
      setHop0Error("Paste the Hop-0 check JSON from the payer or scan its QR code.");
      return;
    }

    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch (err) {
      setHop0Error(`Invalid JSON: ${err?.message || err}`);
      return;
    }

    setVerifyingHop0(true);
    try {
      const res = await verifyHop0CheckOffline({
        check: obj,
        knownHopChallenges: hopChallenges,
        cachedRoots: knownRootsCache.roots || [],
        epochParams,
        seenNullifiers: mySeenNullifiers,
        isLocalhost: networkConfig.isLocalhost,
      });
      setHop0VerifyRes(res);

      if (res.allPassed && res.matchedChallenge) {
        const receivedAt = new Date().toISOString();
        const entryId = `${res.nullifier}:${res.hopCommit}`;
        const exists = hop0Inbox.some((it) => it.id === entryId);
        if (!exists) {
          const newEntry = {
            id: entryId,
            hop0: {
              root: res.root,
              nullifier: res.nullifier,
              hopCommit: res.hopCommit,
              nonce0: res.nonce0,
              y0: res.y0,
              proof: obj.proof,
            },
            hopSecret: res.matchedChallenge,
            epoch: res.epoch,
            expiresAt: res.expiresAt,
            receivedAt,
            verifyMs: res.verifyMs,
            forwards: [],
          };
          const nextInbox = [newEntry, ...hop0Inbox];
          onHop0InboxChange(nextInbox);
          setSelectedInboxKey(newEntry.id);
        } else {
          setSelectedInboxKey(entryId);
        }

        if (onSeenNullifiersChange) {
          const nullifierRecord = {
            nullifier: res.nullifier,
            kind: "hop0",
            challenge: res.x0,
            hopCommit: res.hopCommit,
            hop1Nullifier: res.hop1Nullifier,
            hop1Challenge: null,
            nonce: res.nonce0,
            nonce1: null,
            recipient: account.address,
            acceptedAt: receivedAt,
          };
          onSeenNullifiersChange((prev) => ({
            ...(prev || {}),
            [ownerNullifierKey]: [
              nullifierRecord,
              ...(prev?.[ownerNullifierKey] || []),
            ],
          }));
        }
      }
    } catch (err) {
      setHop0Error(err?.message || String(err));
    } finally {
      setVerifyingHop0(false);
    }
  }

  async function handleForwardHop1() {
    setForwardMsg(null);
    setChainResult(null);

    if (!bobIdentity) {
      setForwardMsg({
        type: "danger",
        text: "Register an anonymous forwarder ID (registerIdentity) in the online section above first.",
      });
      return;
    }
    if (!selectedInboxItem) {
      setForwardMsg({
        type: "danger",
        text: "Receive and verify a Hop-0 check in Step 1 first.",
      });
      return;
    }
    if (!parsedNextChallenge.ok) {
      setForwardMsg({
        type: "danger",
        text: parsedNextChallenge.error || "Paste a challenge from the final recipient.",
      });
      return;
    }

    const idEpoch = bobIdentity.epoch ?? 0;
    const idLeavesList = idTreeLeavesCache?.byEpoch?.[idEpoch] || [];
    if (idLeavesList.length === 0) {
      setForwardMsg({
        type: "danger",
        text: `Local Identity Tree for Epoch #${idEpoch} is empty. Sync trees online first.`,
      });
      return;
    }

    setForwarding(true);
    try {
      const orderedIdCommits = idLeavesList
        .slice()
        .sort((a, b) => a.leafIndex - b.leafIndex)
        .map((item) => item.idCommit);

      let idLeafIndex = bobIdentity.leafIndex;
      if (
        idLeafIndex === undefined ||
        idLeafIndex === null ||
        orderedIdCommits[idLeafIndex] !== bobIdentity.idCommit
      ) {
        idLeafIndex = orderedIdCommits.findIndex(
          (c) => c === bobIdentity.idCommit
        );
      }
      if (idLeafIndex < 0) {
        throw new Error(
          `idCommit not found in Epoch #${idEpoch} Identity Tree.`
        );
      }

      const idMerkleProof = getMerkleProof(
        orderedIdCommits,
        idLeafIndex,
        MERKLE_DEPTH
      );

      const { hop0, hopSecret } = selectedInboxItem;
      const x1 = computeChallengeX(
        parsedNextChallenge.recipient,
        parsedNextChallenge.nonce1
      );
      const y1 = computeY(hopSecret.a1, x1, bobIdentity.b1);

      const { proof: hop1Proof, elapsedMs } = await generateHopProofInBrowser({
        idSecret: bobIdentity.idSecret,
        idSalt: bobIdentity.idSalt,
        b1: bobIdentity.b1,
        idPathElements: idMerkleProof.pathElements,
        idPathIndices: idMerkleProof.pathIndices,
        hopSalt: hopSecret.hopSalt,
        a1: hopSecret.a1,
        idRoot: idMerkleProof.root,
        hopCommit: hop0.hopCommit,
        x1,
        y1,
      });

      const chainPayload = {
        type: "chain",
        hop0,
        hop1: {
          idRoot: idMerkleProof.root,
          recipient: parsedNextChallenge.recipient,
          nonce1: parsedNextChallenge.nonce1,
          y1: y1.toString(),
          proof: hop1Proof,
        },
      };

      const priorForwards = selectedInboxItem.forwards?.length || 0;
      const isHop1Fork = priorForwards >= 1;

      const updatedInbox = hop0Inbox.map((it) =>
        it.id === selectedInboxItem.id
          ? {
              ...it,
              forwards: [
                ...(it.forwards || []),
                {
                  recipient: parsedNextChallenge.recipient,
                  recipientLabel: parsedNextChallenge.recipientLabel,
                  nonce1: parsedNextChallenge.nonce1,
                  forwardedAt: new Date().toISOString(),
                  hopMs: elapsedMs,
                },
              ],
            }
          : it
      );
      onHop0InboxChange(updatedInbox);

      setChainResult({
        payload: chainPayload,
        elapsedMs,
        idEpoch,
        recipientLabel: parsedNextChallenge.recipientLabel,
        forwardNumber: priorForwards + 1,
        isHop1Fork,
      });

      setForwardMsg({
        type: isHop1Fork ? "warning" : "success",
        text: isHop1Fork
          ? `DOUBLE-FORWARD #${priorForwards + 1} (HOP-1 FORK!) signed in ${elapsedMs} ms (0 RPC).`
          : `2-hop anonymous chain check (ID Epoch #${idEpoch}) built in ${elapsedMs} ms with 0 RPC! Multi-frame animated QR (ZKC) enabled automatically.`,
      });
    } catch (err) {
      setForwardMsg({ type: "danger", text: formatTxError(err) });
    } finally {
      setForwarding(false);
    }
  }

  return (
    <div className="stack">
      <section className="card">
        <div className="card-header">
          <div>
            <span className="pill pill-online">
              ONLINE · Epoch #{currentEpoch} · Forwarder (Hop 1 · {noteValueEth} ETH)
            </span>
            <h2>Register Anonymous Forwarder ID ({account.name})</h2>
            <div className="muted small">
              Bound to Epoch #{currentEpoch}: during chain redemption, note epoch and ID epoch must match (<code>Epoch mismatch</code>)
            </div>
          </div>
        </div>

        <p className="helper-tip">
          Registering an anonymous ID proves you hold sufficient collateral (own bond or Web of Trust vouch) without revealing your address when forwarding honestly.
        </p>

        <div className="stats-row">
          <div className="stat-tile">
            <div className="stat-label">Full Bond</div>
            <div className="stat-value mono accent-emerald">
              {balances ? `${Number(balances.bondFormatted).toFixed(4)} ETH` : "—"}
            </div>
          </div>
          <div className="stat-tile">
            <div className="stat-label">Available Bond</div>
            <div
              className={`stat-value mono ${
                balances && balances.availableBondWei < balances.bondWei
                  ? "accent-amber"
                  : ""
              }`}
            >
              {balances
                ? `${Number(balances.availableBondFormatted).toFixed(4)} ETH`
                : "—"}
            </div>
          </div>
          <div className="stat-tile stat-tile-highlight">
            <div className="stat-label">Effective Coverage</div>
            <div className="stat-value mono accent-zk">
              {balances
                ? `${Number(balances.coverageFormatted).toFixed(4)} ETH`
                : "—"}
            </div>
          </div>
          <div className="stat-tile">
            <div className="stat-label">ID / Epoch #{currentEpoch} Tree</div>
            <div className="stat-value mono">
              {bobIdentity
                ? `Ep.#${bobIdentity.epoch ?? 0} (#${bobIdentity.leafIndex})`
                : "Unreg."}{" "}
              · {currentEpochIdCount}/{MAX_LEAVES}
            </div>
          </div>
        </div>

        {bobIdentity && bobIdentity.epoch !== currentEpoch && (
          <div className="alert alert-warning" style={{ marginBottom: 12 }}>
            ID was registered in <strong>Epoch #{bobIdentity.epoch}</strong>, while
            current epoch is <strong>Epoch #{currentEpoch}</strong>. Forwarding Epoch #
            {currentEpoch} notes with this ID will revert with <code>Epoch mismatch</code>.
          </div>
        )}

        <div className="btn-row">
          <button
            type="button"
            className="btn btn-primary"
            onClick={handleRegisterIdentity}
            disabled={busyOnline !== "" || !networkConfig.deployed}
          >
            {busyOnline === "register"
              ? "Generating idProof + registerIdentity…"
              : `Register ID in Epoch #${currentEpoch} (${noteValueEth} ETH)`}
          </button>

          <button
            type="button"
            className="btn btn-secondary"
            onClick={handleSyncIdTree}
            disabled={busyOnline !== "" || !networkConfig.deployed}
          >
            {busyOnline === "sync"
              ? "Syncing…"
              : "Sync ID & Note Roots (Online)"}
          </button>
        </div>

        {onlineMsg && (
          <div className={`alert alert-${onlineMsg.type}`}>
            {onlineMsg.text}{" "}
            {onlineMsg.txHash && <TxLink hash={onlineMsg.txHash} />}
          </div>
        )}
      </section>

      <div className="tab-grid">
        <section className="card card-offline">
          <div className="card-header">
            <div>
              <span className="pill pill-zk">100% OFFLINE · Step 1 (Hop 0)</span>
              <h2>Receive Forwardable Check</h2>
            </div>
          </div>

          <p className="helper-tip">
            Generate a one-time hopCommit for Alice to sign against; secrets (hopSalt, a1) stay on your device so only you can forward this check.
          </p>

          <button
            type="button"
            className="btn btn-zk btn-full"
            onClick={handleCreateHop0Challenge}
          >
            Create Forwarding Challenge (hopCommit + nonce0)
          </button>

          {activeHopChallenge && (
            <QrDisplay
              title="Forwarding Challenge (Hop 0)"
              subtitle="Secrets (hopSalt, a1) saved locally · show this QR to the payer"
              payload={{
                type: "hop0",
                hopCommit: activeHopChallenge.hopCommit,
                nonce0: activeHopChallenge.nonce0,
              }}
              level="M"
              size={210}
              badge="0 RPC"
            />
          )}

          <div className="field" style={{ marginTop: 18 }}>
            <div className="field-label-row">
              <label className="field-label">Incoming Hop-0 Check (JSON / QR)</label>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setScannerTarget("hop0")}
              >
                📷 Scan QR
              </button>
            </div>
            <textarea
              className="textarea mono"
              rows={4}
              placeholder='{"type":"hop0","root":"...","nullifier":"...","hopCommit":"...","nonce0":"...","y0":"...","proof":{...}}'
              value={hop0Input}
              onChange={(e) => setHop0Input(e.target.value)}
            />
          </div>

          <button
            type="button"
            className="btn btn-zk btn-full"
            onClick={() => handleVerifyIncomingHop0()}
            disabled={verifyingHop0 || !hop0Input.trim()}
          >
            {verifyingHop0
              ? "Verifying Hop-0 in WASM…"
              : "Verify Hop-0 Check Offline (0 RPC)"}
          </button>

          {hop0Error && <div className="alert alert-danger">{hop0Error}</div>}

          {hop0VerifyRes && (
            <div className="verify-panel">
              <div
                className={`verify-banner ${
                  hop0VerifyRes.allPassed
                    ? "verify-banner-ok"
                    : "verify-banner-fail"
                }`}
              >
                <strong>
                  {hop0VerifyRes.allPassed
                    ? "✓ Hop-0 check valid and saved to localStorage!"
                    : hop0VerifyRes.nullifierCheck?.status === "double_spend"
                    ? "⚠ DOUBLE-SPEND ATTEMPT DETECTED ON THE SPOT!"
                    : hop0VerifyRes.nullifierCheck?.status === "replay"
                    ? "✕ DUPLICATE HOP-0 CHECK REJECTED (REPLAY)"
                    : hop0VerifyRes.isExpired
                    ? "✕ EXPIRED HOP-0 CHECK REJECTED"
                    : "✕ Hop-0 check verification failed"}
                </strong>
                <span className="pill pill-zk">{hop0VerifyRes.verifyMs} ms</span>
              </div>

              {hop0VerifyRes.nullifierCheck?.status === "double_spend" && (
                <div className="alert alert-danger" style={{ margin: "10px 14px 0" }}>
                  <strong>On-the-spot Double-Spend Alert:</strong>{" "}
                  {hop0VerifyRes.nullifierCheck.message}
                </div>
              )}

              {hop0VerifyRes.nullifierCheck?.status === "replay" && (
                <div className="alert alert-warning" style={{ margin: "10px 14px 0" }}>
                  <strong>Replay Rejected:</strong>{" "}
                  {hop0VerifyRes.nullifierCheck.message}
                </div>
              )}

              {hop0VerifyRes.isExpired && (
                <div className="alert alert-danger" style={{ margin: "10px 14px 0" }}>
                  <strong>Expired Hop-0 Check Rejected:</strong> Epoch #
                  {hop0VerifyRes.epoch} expired at{" "}
                  {formatUnixSec(hop0VerifyRes.expiresAt)}.{" "}
                  <span className="small">
                    (Offline expiry validation relies on your local device clock.)
                  </span>
                </div>
              )}

              <ul className="checklist">
                <li
                  className={
                    hop0VerifyRes.challengeMatch ? "check-ok" : "check-fail"
                  }
                >
                  <span>{hop0VerifyRes.challengeMatch ? "✓" : "✕"}</span>
                  <div>
                    <strong>1. Matching hopCommit & nonce0</strong>
                  </div>
                </li>
                <li
                  className={
                    hop0VerifyRes.rootInCache ? "check-ok" : "check-fail"
                  }
                >
                  <span>{hop0VerifyRes.rootInCache ? "✓" : "✕"}</span>
                  <div>
                    <strong>2. Note root present in local cache</strong>
                  </div>
                </li>
                <li
                  className={
                    hop0VerifyRes.notExpired ? "check-ok" : "check-fail"
                  }
                >
                  <span>{hop0VerifyRes.notExpired ? "✓" : "✕"}</span>
                  <div>
                    <strong>
                      3. Offline epoch expiry check{" "}
                      <span className="muted small">(uses local device clock)</span>
                    </strong>
                    <div className="small muted mono">
                      {!hop0VerifyRes.expiryKnown
                        ? "Missing cached epoch params — sync roots online"
                        : hop0VerifyRes.isExpired
                        ? `EXPIRED at ${formatUnixSec(hop0VerifyRes.expiresAt)}`
                        : `Valid until ${formatUnixSec(hop0VerifyRes.expiresAt)}`}
                    </div>
                  </div>
                </li>
                <li
                  className={
                    hop0VerifyRes.nullifierCheck?.ok ? "check-ok" : "check-fail"
                  }
                >
                  <span>{hop0VerifyRes.nullifierCheck?.ok ? "✓" : "✕"}</span>
                  <div>
                    <strong>4. Local nullifier database</strong>
                    <div className="small muted mono">
                      {hop0VerifyRes.nullifierCheck?.ok
                        ? `Fresh nullifier (${shortHex(hop0VerifyRes.nullifier, 10, 6)})`
                        : hop0VerifyRes.nullifierCheck?.status === "double_spend"
                        ? "DOUBLE-SPEND CONFLICT"
                        : "REPLAY — already accepted locally"}
                    </div>
                  </div>
                </li>
                <li
                  className={
                    hop0VerifyRes.proofValid ? "check-ok" : "check-fail"
                  }
                >
                  <span>{hop0VerifyRes.proofValid ? "✓" : "✕"}</span>
                  <div>
                    <strong>
                      5. SpendVerifier Groth16 ({hop0VerifyRes.verifyMs} ms · 0 RPC)
                    </strong>
                  </div>
                </li>
              </ul>
            </div>
          )}
        </section>

        <section className="card card-offline">
          <div className="card-header">
            <div>
              <span className="pill pill-zk">100% OFFLINE · Step 2 (Hop 1)</span>
              <h2>Forward Check to Next Recipient</h2>
            </div>
          </div>

          <p className="helper-tip">
            Wrap the verified Hop-0 check with a fresh hop.circom proof; forwarding the same check twice triggers a Hop-1 fork that slashes only you.
          </p>

          <div className="field">
            <label className="field-label">1. Select a verified Hop-0 check</label>
            {hop0Inbox.length === 0 ? (
              <div className="empty-state">
                No verified Hop-0 checks yet. Verify an incoming check in Step 1 first.
              </div>
            ) : (
              <div className="note-list">
                {hop0Inbox.map((item) => {
                  const fwdCount = item.forwards?.length || 0;
                  const isSelected = selectedInboxItem?.id === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={`note-item ${isSelected ? "note-item-selected" : ""}`}
                      onClick={() => {
                        setSelectedInboxKey(item.id);
                        setChainResult(null);
                        setForwardMsg(null);
                      }}
                    >
                      <div className="note-item-top">
                        <span className="mono">
                          nullifier: {shortHex(item.hop0.nullifier, 10, 6)}
                        </span>
                        {fwdCount === 0 ? (
                          <span className="pill pill-online">Not forwarded</span>
                        ) : (
                          <span className="pill pill-danger">
                            Forwarded ({fwdCount}×) · Hop-1 fork
                          </span>
                        )}
                      </div>
                      <div className="note-item-meta muted small mono">
                        <span>hopCommit: {shortHex(item.hop0.hopCommit, 10, 6)}</span>
                        {fwdCount > 0 && (
                          <span>
                            To:{" "}
                            {item.forwards
                              .map((f) => f.recipientLabel.split(" ")[0])
                              .join(" → ")}
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="field">
            <div className="field-label-row">
              <label className="field-label">
                2. Final recipient challenge ({"{ recipient, nonce }"})
              </label>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setScannerTarget("nextChallenge")}
              >
                📷 Scan QR
              </button>
            </div>
            <textarea
              className="textarea mono"
              rows={3}
              placeholder='{"recipient":"0x...","nonce":"987654321"}'
              value={nextRecipientChallenge}
              onChange={(e) => setNextRecipientChallenge(e.target.value)}
            />
            {!parsedNextChallenge.empty && parsedNextChallenge.ok && (
              <div className="parsed-chip">
                ✓ Recipient: <strong>{parsedNextChallenge.recipientLabel}</strong> (
                <span className="mono">{shortHex(parsedNextChallenge.recipient)}</span>) ·
                nonce1: <span className="mono">{shortHex(parsedNextChallenge.nonce1, 8, 6)}</span>
              </div>
            )}
            {!parsedNextChallenge.empty && !parsedNextChallenge.ok && (
              <div className="alert alert-danger">{parsedNextChallenge.error}</div>
            )}
          </div>

          <button
            type="button"
            className="btn btn-zk btn-full"
            onClick={handleForwardHop1}
            disabled={
              forwarding ||
              !bobIdentity ||
              !selectedInboxItem ||
              !parsedNextChallenge.ok
            }
          >
            {forwarding
              ? "Generating Groth16 hopProof in browser (WASM)…"
              : selectedInboxItem && (selectedInboxItem.forwards?.length || 0) > 0
              ? `⚠ Forward Again (Hop-1 Fork #${(selectedInboxItem.forwards?.length || 0) + 1})`
              : "🔁 Generate hopProof & Build 2-Hop Check (WASM)"}
          </button>

          {forwardMsg && (
            <div className={`alert alert-${forwardMsg.type}`}>{forwardMsg.text}</div>
          )}

          {chainResult && (
            <QrDisplay
              title={`2-Hop Chain Check (${chainResult.recipientLabel.split(" ")[0]})`}
              subtitle={`ID Epoch #${chainResult.idEpoch} · hopProof in ${chainResult.elapsedMs} ms · 0 RPC`}
              payload={chainResult.payload}
              level="L"
              size={280}
              badge={`${chainResult.elapsedMs} ms · 0 RPC`}
            />
          )}
        </section>
      </div>

      {scannerTarget && (
        <QrScannerModal
          title={
            scannerTarget === "hop0"
              ? "Scan Hop-0 Check QR"
              : "Scan Recipient Challenge QR"
          }
          onScan={(text) => {
            if (scannerTarget === "hop0") {
              setHop0Input(text);
              handleVerifyIncomingHop0(text);
            } else {
              setNextRecipientChallenge(text);
            }
          }}
          onClose={() => setScannerTarget(null)}
        />
      )}
    </div>
  );
}
