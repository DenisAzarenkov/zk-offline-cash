import { useEffect, useMemo, useState } from "react";
import { ethers } from "ethers";
import {
  MAX_LEAVES,
  MERKLE_DEPTH,
  findAccountByAddress,
  shortHex,
} from "../lib/constants";
import {
  formatDurationSec,
  formatTxError,
  getOfflineCashSignerContract,
  syncTreeLeavesFromChain,
} from "../lib/rpc";
import {
  addressToField,
  computeChallengeX,
  computeCommitment,
  computeHop0ChallengeX,
  computeNullifier,
  computeY,
  generateMintProofInBrowser,
  generateSpendProofInBrowser,
  getMerkleProof,
  randomFieldElement,
} from "../lib/zk";
import QrDisplay from "./QrDisplay";
import QrScannerModal from "./QrScannerModal";
import TxLink from "./TxLink";

export default function AliceTab({
  account,
  networkConfig,
  offlineMode,
  epochInfo,
  balances,
  onRefreshBalances,
  notes,
  onNotesChange,
  treeLeavesCache,
  onTreeLeavesChange,
}) {
  const noteValueEth = epochInfo?.noteValueEth || networkConfig.noteValueEth;
  const noteValueWei = epochInfo?.noteValueWei || networkConfig.noteValueWei;

  const [busyAction, setBusyAction] = useState("");
  const [onlineMsg, setOnlineMsg] = useState(null);
  const [withdrawAmount, setWithdrawAmount] = useState(noteValueEth);

  useEffect(() => {
    setWithdrawAmount(noteValueEth);
  }, [noteValueEth]);

  // Offline spending state
  const [selectedNoteC, setSelectedNoteC] = useState(() => notes[0]?.C || "");
  const [challengeInput, setChallengeInput] = useState("");
  const [showScanner, setShowScanner] = useState(false);
  const [signing, setSigning] = useState(false);
  const [offlineMsg, setOfflineMsg] = useState(null);
  const [signedResult, setSignedResult] = useState(null);

  const selectedNote = useMemo(
    () => notes.find((n) => n.C === selectedNoteC) || notes[0] || null,
    [notes, selectedNoteC]
  );

  const currentEpoch = epochInfo?.currentEpoch ?? 0;
  const blockTimestamp = epochInfo?.blockTimestamp ?? Math.floor(Date.now() / 1000);

  const maxMintableNotes =
    balances && noteValueWei > 0n
      ? Number(balances.coverageWei / noteValueWei)
      : 0;
  const mintedCount = balances ? balances.mintedNotesCount : 0;
  const remainingMintCapacity = Math.max(0, maxMintableNotes - mintedCount);

  const withdrawReq = balances?.withdrawRequest;
  const withdrawRemainingSec = withdrawReq?.active
    ? Math.max(0, withdrawReq.unlockTime - blockTimestamp)
    : 0;
  const withdrawReady = withdrawReq?.active && withdrawRemainingSec === 0;

  const currentEpochLeavesCount =
    treeLeavesCache?.byEpoch?.[currentEpoch]?.length || 0;

  const parsedChallenge = useMemo(() => {
    const trimmed = challengeInput.trim();
    if (!trimmed) return { ok: false, empty: true };
    try {
      const obj = JSON.parse(trimmed);

      if (
        obj.type === "hop0" ||
        (obj.hopCommit !== undefined && obj.nonce0 !== undefined)
      ) {
        if (!obj.hopCommit || obj.nonce0 === undefined || obj.nonce0 === null) {
          return {
            ok: false,
            error:
              'Forwarding challenge must include "type": "hop0", "hopCommit", and "nonce0".',
          };
        }
        return {
          ok: true,
          mode: "hop0",
          hopCommit: BigInt(obj.hopCommit).toString(),
          nonce0: BigInt(obj.nonce0).toString(),
          recipientLabel: "Forwarder (Hop 0 · anonymous)",
        };
      }

      if (!obj.recipient || obj.nonce === undefined || obj.nonce === null) {
        return {
          ok: false,
          error:
            'JSON must be either a direct challenge { recipient, nonce } or a forwarding challenge { type: "hop0", hopCommit, nonce0 }.',
        };
      }
      const normalized = ethers.getAddress(obj.recipient);
      const nonceStr = BigInt(obj.nonce).toString();
      const known = findAccountByAddress(normalized, account.address);
      return {
        ok: true,
        mode: "direct",
        recipient: normalized,
        nonce: nonceStr,
        recipientLabel: known ? `${known.name} (${known.role})` : "Recipient",
      };
    } catch (err) {
      return {
        ok: false,
        error: `Invalid challenge JSON: ${err?.message || err}`,
      };
    }
  }, [challengeInput, account.address]);

  async function handleDepositBond() {
    setBusyAction("bond");
    setOnlineMsg(null);
    try {
      const contract = await getOfflineCashSignerContract("alice");
      const tx = await contract.depositBond({ value: noteValueWei });
      const receipt = await tx.wait();
      setOnlineMsg({
        type: "success",
        text: `Bond +${noteValueEth} ETH deposited.`,
        txHash: receipt.hash,
      });
      await onRefreshBalances();
    } catch (err) {
      setOnlineMsg({ type: "danger", text: formatTxError(err) });
    } finally {
      setBusyAction("");
    }
  }

  async function handleRequestWithdraw() {
    setBusyAction("req-withdraw");
    setOnlineMsg(null);
    try {
      const amtWei = ethers.parseEther(withdrawAmount.trim());
      const contract = await getOfflineCashSignerContract("alice");
      const tx = await contract.requestWithdrawBond(amtWei);
      const receipt = await tx.wait();
      setOnlineMsg({
        type: "warning",
        text: `Withdrawal requested for ${withdrawAmount} ETH (14-day timelock). Available bond dropped immediately, while full bond remains slashable.`,
        txHash: receipt.hash,
      });
      await onRefreshBalances();
    } catch (err) {
      setOnlineMsg({ type: "danger", text: formatTxError(err) });
    } finally {
      setBusyAction("");
    }
  }

  async function handleCancelWithdraw() {
    setBusyAction("cancel-withdraw");
    setOnlineMsg(null);
    try {
      const contract = await getOfflineCashSignerContract("alice");
      const tx = await contract.cancelWithdrawBond();
      const receipt = await tx.wait();
      setOnlineMsg({
        type: "success",
        text: "Withdrawal request canceled; available bond restored.",
        txHash: receipt.hash,
      });
      await onRefreshBalances();
    } catch (err) {
      setOnlineMsg({ type: "danger", text: formatTxError(err) });
    } finally {
      setBusyAction("");
    }
  }

  async function handleExecuteWithdraw() {
    setBusyAction("exec-withdraw");
    setOnlineMsg(null);
    try {
      const contract = await getOfflineCashSignerContract("alice");
      const tx = await contract.executeWithdrawBond();
      const receipt = await tx.wait();

      let paid = "0";
      for (const log of receipt.logs) {
        try {
          const parsed = contract.interface.parseLog(log);
          if (parsed && parsed.name === "BondWithdrawn") {
            paid = ethers.formatEther(parsed.args.amount);
            break;
          }
        } catch {
          // ignore
        }
      }

      setOnlineMsg({
        type: Number(paid) > 0 ? "success" : "warning",
        text:
          Number(paid) > 0
            ? `Withdrawal executed: ${paid} ETH returned.`
            : "Withdrawal executed with 0 ETH payout — bond was slashed during the timelock.",
        txHash: receipt.hash,
      });
      await onRefreshBalances();
    } catch (err) {
      setOnlineMsg({ type: "danger", text: formatTxError(err) });
    } finally {
      setBusyAction("");
    }
  }

  async function handleSyncTree() {
    setBusyAction("sync");
    setOnlineMsg(null);
    try {
      const { byEpoch, totalCount } = await syncTreeLeavesFromChain();
      onTreeLeavesChange({
        syncedAt: new Date().toISOString(),
        byEpoch,
      });
      setOnlineMsg({
        type: "success",
        text: `Epoch Merkle trees synced in chunks: ${totalCount} total leaves (Epoch #${currentEpoch}: ${byEpoch[currentEpoch]?.length || 0}).`,
      });
      await onRefreshBalances();
    } catch (err) {
      setOnlineMsg({ type: "danger", text: formatTxError(err) });
    } finally {
      setBusyAction("");
    }
  }

  async function handleMintNote() {
    setBusyAction("mint");
    setOnlineMsg(null);
    try {
      const contract = await getOfflineCashSignerContract("alice");
      const [liveEpochBn, liveNoteVal] = await Promise.all([
        contract.currentEpoch(),
        contract.NOTE_VALUE(),
      ]);
      const liveEpoch = Number(liveEpochBn);

      const [effectiveCoverage, currentMinted] = await Promise.all([
        contract.getEffectiveCoverage(account.address),
        contract.mintedNotesInEpoch(account.address, liveEpoch),
      ]);
      const requiredCoverage = (currentMinted + 1n) * liveNoteVal;
      if (effectiveCoverage < requiredCoverage) {
        throw new Error(
          `Insufficient coverage: available coverage ${ethers.formatEther(effectiveCoverage)} ETH, need ${ethers.formatEther(requiredCoverage)} ETH for note #${Number(currentMinted) + 1} in Epoch #${liveEpoch}.`
        );
      }

      const s = randomFieldElement();
      const a = randomFieldElement();
      const b = addressToField(account.address);
      const C = computeCommitment(s, a, b);
      const nullifier = computeNullifier(s, C);

      setOnlineMsg({
        type: "info",
        text: "Generating Groth16 mintProof in browser (WASM)…",
      });

      const { solidity, elapsedMs } = await generateMintProofInBrowser({
        s,
        a,
        b,
        C,
      });

      setOnlineMsg({
        type: "info",
        text: `mintProof ready in ${elapsedMs} ms. Submitting mintNote (${ethers.formatEther(liveNoteVal)} ETH) to Epoch #${liveEpoch}…`,
      });

      const tx = await contract.mintNote(
        C,
        solidity.pA,
        solidity.pB,
        solidity.pC,
        { value: liveNoteVal }
      );
      const receipt = await tx.wait();

      let leafIndex = null;
      let newRoot = null;
      let mintedEpoch = liveEpoch;
      for (const log of receipt.logs) {
        try {
          const parsed = contract.interface.parseLog(log);
          if (parsed && parsed.name === "NoteMinted") {
            leafIndex = Number(parsed.args.leafIndex);
            newRoot = parsed.args.newRoot.toString();
            mintedEpoch = Number(parsed.args.epoch);
            break;
          }
        } catch {
          // ignore
        }
      }

      const { byEpoch } = await syncTreeLeavesFromChain();
      onTreeLeavesChange({
        syncedAt: new Date().toISOString(),
        byEpoch,
      });

      const epochLeaves = byEpoch[mintedEpoch] || [];
      const resolvedLeafIndex =
        leafIndex !== null
          ? leafIndex
          : epochLeaves.findIndex((item) => item.C === C.toString());

      const newNote = {
        C: C.toString(),
        s: s.toString(),
        a: a.toString(),
        b: b.toString(),
        nullifier: nullifier.toString(),
        leafIndex: resolvedLeafIndex,
        epoch: mintedEpoch,
        noteValueEth: ethers.formatEther(liveNoteVal),
        mintedRoot: newRoot,
        mintedAt: new Date().toISOString(),
        mintProofMs: elapsedMs,
        txHash: receipt.hash,
        spends: [],
      };

      const nextNotes = [newNote, ...notes];
      onNotesChange(nextNotes);
      setSelectedNoteC(newNote.C);

      setOnlineMsg({
        type: "success",
        text: `Note ${ethers.formatEther(liveNoteVal)} ETH inserted into Epoch #${mintedEpoch} at leaf #${resolvedLeafIndex}! WASM mintProof: ${elapsedMs} ms.`,
        txHash: receipt.hash,
      });
      await onRefreshBalances();
    } catch (err) {
      setOnlineMsg({ type: "danger", text: formatTxError(err) });
    } finally {
      setBusyAction("");
    }
  }

  async function handleSignOfflineCheck() {
    setOfflineMsg(null);
    setSignedResult(null);

    if (!selectedNote) {
      setOfflineMsg({
        type: "danger",
        text: "Mint at least one note in the online section first.",
      });
      return;
    }
    if (!parsedChallenge.ok) {
      setOfflineMsg({
        type: "danger",
        text: parsedChallenge.error || "Paste or scan a challenge from the recipient.",
      });
      return;
    }

    const noteEpoch = selectedNote.epoch ?? 0;
    const epochLeaves = treeLeavesCache?.byEpoch?.[noteEpoch] || [];
    if (epochLeaves.length === 0) {
      setOfflineMsg({
        type: "danger",
        text: `Local Merkle tree for Epoch #${noteEpoch} is empty. Sync trees online before going offline.`,
      });
      return;
    }

    setSigning(true);
    try {
      const orderedLeaves = epochLeaves
        .slice()
        .sort((a, b) => a.leafIndex - b.leafIndex)
        .map((item) => item.C);

      let leafIndex = selectedNote.leafIndex;
      if (
        leafIndex === undefined ||
        leafIndex === null ||
        orderedLeaves[leafIndex] !== selectedNote.C
      ) {
        leafIndex = orderedLeaves.findIndex((c) => c === selectedNote.C);
      }
      if (leafIndex < 0) {
        throw new Error(
          `Note commitment C not found in Epoch #${noteEpoch} tree. Click "Sync Merkle Trees".`
        );
      }

      const merkleProof = getMerkleProof(orderedLeaves, leafIndex, MERKLE_DEPTH);
      const nullifier = computeNullifier(selectedNote.s, selectedNote.C);

      const isHop0 = parsedChallenge.mode === "hop0";
      const x = isHop0
        ? computeHop0ChallengeX(parsedChallenge.hopCommit, parsedChallenge.nonce0)
        : computeChallengeX(parsedChallenge.recipient, parsedChallenge.nonce);
      const y = computeY(selectedNote.a, x, selectedNote.b);

      const { proof, elapsedMs } = await generateSpendProofInBrowser({
        s: selectedNote.s,
        a: selectedNote.a,
        b: selectedNote.b,
        root: merkleProof.root,
        nullifier,
        x,
        y,
        pathElements: merkleProof.pathElements,
        pathIndices: merkleProof.pathIndices,
      });

      const checkPayload = isHop0
        ? {
            type: "hop0",
            root: merkleProof.root,
            nullifier: nullifier.toString(),
            hopCommit: parsedChallenge.hopCommit,
            nonce0: parsedChallenge.nonce0,
            y0: y.toString(),
            proof,
          }
        : {
            root: merkleProof.root,
            nullifier: nullifier.toString(),
            recipient: parsedChallenge.recipient,
            nonce: parsedChallenge.nonce,
            y: y.toString(),
            proof,
          };

      const spendEntry = {
        mode: parsedChallenge.mode,
        recipientLabel: parsedChallenge.recipientLabel,
        nonce: isHop0 ? parsedChallenge.nonce0 : parsedChallenge.nonce,
        root: merkleProof.root,
        x: x.toString(),
        signedAt: new Date().toISOString(),
        proofMs: elapsedMs,
      };

      const updatedNotes = notes.map((n) =>
        n.C === selectedNote.C
          ? { ...n, leafIndex, spends: [...(n.spends || []), spendEntry] }
          : n
      );
      onNotesChange(updatedNotes);

      const priorSpends = selectedNote.spends?.length || 0;
      const isDoubleSpend = priorSpends >= 1;

      setSignedResult({
        payload: checkPayload,
        mode: parsedChallenge.mode,
        elapsedMs,
        x: x.toString(),
        leafIndex,
        epoch: noteEpoch,
        poolSize: orderedLeaves.length,
        recipientLabel: parsedChallenge.recipientLabel,
        isDoubleSpend,
        spendNumber: priorSpends + 1,
      });

      setOfflineMsg({
        type: isDoubleSpend ? "warning" : "success",
        text: isDoubleSpend
          ? `DOUBLE-SPEND #${priorSpends + 1} (Epoch #${noteEpoch}) signed in ${elapsedMs} ms (0 RPC).`
          : isHop0
          ? `Forwardable Hop-0 check (Epoch #${noteEpoch}) signed in ${elapsedMs} ms (0 RPC)!`
          : `Anonymous direct check (Epoch #${noteEpoch}, pool of ${orderedLeaves.length} leaves) signed in ${elapsedMs} ms (0 RPC).`,
      });
    } catch (err) {
      setOfflineMsg({ type: "danger", text: formatTxError(err) });
    } finally {
      setSigning(false);
    }
  }

  return (
    <div className="tab-grid">
      {/* ONLINE SECTION */}
      <section className="card">
        <div className="card-header">
          <div>
            <span className="pill pill-online">
              ONLINE · Epoch #{currentEpoch} · Note {noteValueEth} ETH
            </span>
            <h2>{account.name} — Bond, Timelock & Note Minting</h2>
            <div className="mono muted small">{account.address}</div>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onRefreshBalances}
            disabled={offlineMode}
          >
            ↻ Refresh
          </button>
        </div>

        <p className="helper-tip">
          Deposit collateral (or get vouched in Trust Graph) to mint anonymous notes; sync Merkle trees before going offline.
        </p>

        <div className="stats-row">
          <div className="stat-tile">
            <div className="stat-label">Full Bond (slashable)</div>
            <div className="stat-value mono accent-emerald">
              {balances ? `${Number(balances.bondFormatted).toFixed(4)} ETH` : "—"}
            </div>
          </div>
          <div className="stat-tile">
            <div className="stat-label">Available Bond (for new mints)</div>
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
            <div className="stat-label">Effective Coverage (Web of Trust)</div>
            <div className="stat-value mono accent-zk">
              {balances
                ? `${Number(balances.coverageFormatted).toFixed(4)} ETH`
                : "—"}
            </div>
          </div>
          <div className="stat-tile">
            <div className="stat-label">Minted in Epoch #{currentEpoch}</div>
            <div className="stat-value mono">
              {balances
                ? `${mintedCount} / ${maxMintableNotes} (+${remainingMintCapacity})`
                : "—"}
            </div>
          </div>
        </div>

        <div className="muted small" style={{ marginBottom: 12 }}>
          ETH Balance:{" "}
          <strong className="mono">
            {balances ? `${Number(balances.ethFormatted).toFixed(5)} ETH` : "—"}
          </strong>{" "}
          · Leaves in Epoch #{currentEpoch}:{" "}
          <strong className="mono">
            {currentEpochLeavesCount} / {MAX_LEAVES}
          </strong>
        </div>

        <div className="btn-row">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={handleDepositBond}
            disabled={busyAction !== "" || !networkConfig.deployed}
          >
            {busyAction === "bond"
              ? "Sending depositBond…"
              : `Deposit Bond ${noteValueEth} ETH`}
          </button>

          <button
            type="button"
            className="btn btn-primary"
            onClick={handleMintNote}
            disabled={busyAction !== "" || !networkConfig.deployed}
          >
            {busyAction === "mint"
              ? "WASM mintProof + mintNote…"
              : `Mint Note ${noteValueEth} ETH`}
          </button>

          <button
            type="button"
            className="btn btn-ghost"
            onClick={handleSyncTree}
            disabled={busyAction !== "" || !networkConfig.deployed}
          >
            {busyAction === "sync"
              ? "Syncing…"
              : "Sync Merkle Trees"}
          </button>
        </div>

        {/* Bond Withdrawal Timelock Box */}
        <div className="timelock-box">
          <div className="timelock-header">
            <strong>Bond Withdrawal Timelock (14 days)</strong>
            {withdrawReq?.active ? (
              <span
                className={`pill ${withdrawReady ? "pill-online" : "pill-warn"}`}
              >
                {withdrawReady
                  ? `✓ Ready: ${withdrawReq.amountFormatted} ETH`
                  : `⏳ ${withdrawReq.amountFormatted} ETH · ${formatDurationSec(withdrawRemainingSec)} left`}
              </span>
            ) : (
              <span className="muted small">No active request</span>
            )}
          </div>
          <div className="muted small" style={{ marginTop: 4 }}>
            Requesting withdrawal blocks new mints immediately while keeping your full bond slashable until the 14-day claim window expires.
          </div>

          <div className="form-row" style={{ marginTop: 8 }}>
            <input
              type="text"
              className="input mono"
              value={withdrawAmount}
              onChange={(e) => setWithdrawAmount(e.target.value)}
              placeholder={noteValueEth}
              style={{ maxWidth: 120 }}
            />
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={handleRequestWithdraw}
              disabled={busyAction !== "" || !networkConfig.deployed}
            >
              Request Withdraw (14d)
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={handleCancelWithdraw}
              disabled={busyAction !== "" || !withdrawReq?.active}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={handleExecuteWithdraw}
              disabled={busyAction !== "" || !withdrawReq?.active}
            >
              Execute After Timelock
            </button>
          </div>
        </div>

        {onlineMsg && (
          <div className={`alert alert-${onlineMsg.type}`}>
            {onlineMsg.text}{" "}
            {onlineMsg.txHash && <TxLink hash={onlineMsg.txHash} />}
          </div>
        )}
      </section>

      {/* OFFLINE SECTION */}
      <section className="card card-offline">
        <div className="card-header">
          <div>
            <span className="pill pill-zk">100% OFFLINE · Direct Check or Hop 0</span>
            <h2>Sign Anonymous Offline Check</h2>
            <div className="muted small">
              Builds a Merkle witness from the selected note&apos;s epoch tree and proves spend.circom in WASM (0 RPC)
            </div>
          </div>
        </div>

        <p className="helper-tip">
          Signing the same note once keeps your address hidden; signing it twice reveals your address via linear interpolation on-chain.
        </p>

        <div className="field">
          <label className="field-label">1. Select a minted note from localStorage</label>
          {notes.length === 0 ? (
            <div className="empty-state">
              No minted notes on {networkConfig.name} yet. Deposit bond and mint a note ({noteValueEth} ETH) in the online panel.
            </div>
          ) : (
            <div className="note-list">
              {notes.map((note) => {
                const spendCount = note.spends?.length || 0;
                const isSelected = selectedNote?.C === note.C;
                return (
                  <button
                    key={note.C}
                    type="button"
                    className={`note-item ${isSelected ? "note-item-selected" : ""}`}
                    onClick={() => {
                      setSelectedNoteC(note.C);
                      setSignedResult(null);
                      setOfflineMsg(null);
                    }}
                  >
                    <div className="note-item-top">
                      <span className="mono">
                        Ep. #{note.epoch ?? 0} · Leaf #{note.leafIndex ?? "?"} ·{" "}
                        {note.noteValueEth || noteValueEth} ETH
                      </span>
                      {spendCount === 0 ? (
                        <span className="pill pill-online">Unspent</span>
                      ) : (
                        <span className="pill pill-danger">
                          Spent ({spendCount}×)
                        </span>
                      )}
                    </div>
                    <div className="note-item-meta muted small mono">
                      <span>C: {shortHex(note.C, 8, 6)}</span>
                      {spendCount > 0 && (
                        <span>
                          To:{" "}
                          {note.spends
                            .map((sp) => sp.recipientLabel.split(" ")[0])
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
              2. Recipient or Forwarder Challenge (QR / JSON)
            </label>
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
            rows={3}
            placeholder='{"recipient":"0x...","nonce":"123"} or {"type":"hop0","hopCommit":"...","nonce0":"..."}'
            value={challengeInput}
            onChange={(e) => setChallengeInput(e.target.value)}
          />

          {!parsedChallenge.empty && parsedChallenge.ok && (
            <div className="parsed-chip">
              {parsedChallenge.mode === "hop0" ? (
                <>
                  🔁 <strong>Forwarding Challenge (Hop 0)</strong> · hopCommit:{" "}
                  <span className="mono">{shortHex(parsedChallenge.hopCommit, 10, 6)}</span> ·
                  nonce0: <span className="mono">{shortHex(parsedChallenge.nonce0, 8, 6)}</span>
                </>
              ) : (
                <>
                  ✓ <strong>Direct Challenge</strong> · {parsedChallenge.recipientLabel} (
                  <span className="mono">{shortHex(parsedChallenge.recipient)}</span>) ·
                  nonce: <span className="mono">{shortHex(parsedChallenge.nonce, 8, 6)}</span>
                </>
              )}
            </div>
          )}
          {!parsedChallenge.empty && !parsedChallenge.ok && (
            <div className="alert alert-danger">{parsedChallenge.error}</div>
          )}
        </div>

        <button
          type="button"
          className="btn btn-zk btn-full"
          onClick={handleSignOfflineCheck}
          disabled={signing || !selectedNote || !parsedChallenge.ok}
        >
          {signing
            ? "Building Merkle witness + Groth16 spendProof (WASM)…"
            : parsedChallenge.mode === "hop0"
            ? "🔁 Sign Forwardable Hop-0 Check (WASM)"
            : selectedNote && (selectedNote.spends?.length || 0) > 0
            ? `⚠ Sign Anonymous Check (Double-Spend #${(selectedNote.spends?.length || 0) + 1})`
            : "Sign Anonymous Offline Check (WASM Groth16)"}
        </button>

        {offlineMsg && (
          <div className={`alert alert-${offlineMsg.type}`}>{offlineMsg.text}</div>
        )}

        {signedResult && (
          <QrDisplay
            title={
              signedResult.mode === "hop0"
                ? `Hop-0 Check #${signedResult.spendNumber} (Epoch #${signedResult.epoch})`
                : `Anonymous Check #${signedResult.spendNumber} for ${signedResult.recipientLabel}`
            }
            subtitle={`Epoch #${signedResult.epoch} · hides C and payer address · ${signedResult.elapsedMs} ms`}
            payload={signedResult.payload}
            level="L"
            size={270}
            badge={`${signedResult.elapsedMs} ms · 0 RPC`}
          />
        )}
      </section>

      {showScanner && (
        <QrScannerModal
          title="Scan Challenge QR"
          onScan={(text) => setChallengeInput(text)}
          onClose={() => setShowScanner(false)}
        />
      )}
    </div>
  );
}
