import { useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { shortHex } from "../lib/constants";
import {
  connectMetaMaskWallet,
  createFreshBurnerWallet,
  hasMetaMask,
  importBurnerKey,
  switchBackToBurner,
} from "../lib/wallet";
import { formatTxError } from "../lib/rpc";

export default function TestnetWalletBar({
  networkConfig,
  walletState,
  onWalletChange,
  balance,
  offlineMode,
}) {
  const [copied, setCopied] = useState(false);
  const [showQr, setShowQr] = useState(false);
  const [showKeyModal, setShowKeyModal] = useState(false);
  const [importInput, setImportInput] = useState("");
  const [msg, setMsg] = useState(null);
  const [connecting, setConnecting] = useState(false);

  async function copyText(val) {
    try {
      await navigator.clipboard.writeText(val);
    } catch {
      const el = document.createElement("textarea");
      el.value = val;
      document.body.appendChild(el);
      el.select();
      document.execCommand("copy");
      document.body.removeChild(el);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  }

  async function handleConnectMetaMask() {
    setConnecting(true);
    setMsg(null);
    try {
      const next = await connectMetaMaskWallet(networkConfig);
      onWalletChange(next);
      setMsg({
        type: "success",
        text: `Connected MetaMask (${shortHex(next.address)}) on ${networkConfig.name}.`,
      });
    } catch (err) {
      setMsg({ type: "danger", text: formatTxError(err) });
    } finally {
      setConnecting(false);
    }
  }

  function handleSwitchToBurner() {
    const next = switchBackToBurner();
    onWalletChange(next);
    setMsg({
      type: "info",
      text: `Switched back to built-in Burner Wallet (${shortHex(next.address)}).`,
    });
  }

  function handleImportKey(e) {
    e.preventDefault();
    setMsg(null);
    try {
      const next = importBurnerKey(importInput);
      onWalletChange(next);
      setImportInput("");
      setShowKeyModal(false);
      setMsg({
        type: "success",
        text: `Private key imported! Active address: ${shortHex(next.address)}.`,
      });
    } catch (err) {
      setMsg({
        type: "danger",
        text: `Invalid private key: ${err?.message || err}`,
      });
    }
  }

  function handleNewBurner() {
    const next = createFreshBurnerWallet();
    onWalletChange(next);
    setMsg({
      type: "warning",
      text: `Generated fresh Burner Wallet: ${shortHex(next.address)}.`,
    });
  }

  return (
    <section className="wallet-bar">
      <div className="wallet-bar-top">
        <div className="wallet-identity">
          <span className="pill pill-online">
            {walletState.mode === "metamask"
              ? "🦊 MetaMask"
              : "📱 Burner Wallet (Chrome PWA)"}
          </span>
          <strong className="mono">{shortHex(walletState.address, 10, 8)}</strong>
          <span className="mono accent-emerald">
            {balance ? `${Number(balance.ethFormatted).toFixed(5)} ETH` : "—"}
          </span>
          <span className="muted small mono">
            Note value: {networkConfig.noteValueEth} ETH
          </span>
        </div>

        <div className="btn-row">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => copyText(walletState.address)}
          >
            {copied ? "✓ Copied" : "Copy Address"}
          </button>

          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setShowQr((v) => !v)}
          >
            {showQr ? "Hide QR" : "Address QR"}
          </button>

          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setShowKeyModal((v) => !v)}
          >
            Export / Import Key
          </button>

          {walletState.mode === "burner" && hasMetaMask() && (
            <button
              type="button"
              className="btn btn-zk btn-sm"
              onClick={handleConnectMetaMask}
              disabled={connecting || offlineMode}
            >
              {connecting ? "Connecting…" : "Connect MetaMask"}
            </button>
          )}

          {walletState.mode === "metamask" && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={handleSwitchToBurner}
            >
              Switch to Burner
            </button>
          )}
        </div>
      </div>

      {showQr && (
        <div className="wallet-qr-drawer">
          <div className="qr-canvas-wrap" style={{ marginBottom: 0 }}>
            <QRCodeSVG
              value={walletState.address}
              size={164}
              level="M"
              bgColor="#ffffff"
              fgColor="#090b10"
              marginSize={2}
            />
          </div>
          <div className="small">
            <strong>Fund with Base Sepolia ETH</strong>
            <div className="mono muted" style={{ wordBreak: "break-all", marginTop: 4 }}>
              {walletState.address}
            </div>
            <div className="muted" style={{ marginTop: 6 }}>
              Scan this address QR from your main wallet or a Base Sepolia
              faucet to fund the Burner Wallet on this device.
            </div>
          </div>
        </div>
      )}

      {showKeyModal && (
        <div className="wallet-key-drawer">
          {walletState.mode === "burner" && walletState.privateKey && (
            <div style={{ marginBottom: 12 }}>
              <div className="field-label">
                Export current Burner Wallet private key (testnet only!)
              </div>
              <div className="form-row">
                <input
                  type="text"
                  className="input mono"
                  readOnly
                  value={walletState.privateKey}
                />
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => copyText(walletState.privateKey)}
                >
                  Copy Key
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={handleNewBurner}
                >
                  Generate New
                </button>
              </div>
            </div>
          )}

          <form onSubmit={handleImportKey}>
            <div className="field-label">Import testnet private key</div>
            <div className="form-row">
              <input
                type="password"
                className="input mono"
                value={importInput}
                onChange={(e) => setImportInput(e.target.value)}
                placeholder="0x..."
              />
              <button
                type="submit"
                className="btn btn-primary btn-sm"
                disabled={!importInput.trim()}
              >
                Import
              </button>
            </div>
          </form>
        </div>
      )}

      {msg && <div className={`alert alert-${msg.type}`}>{msg.text}</div>}
    </section>
  );
}
