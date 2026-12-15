import { useEffect, useMemo, useState } from "react";
import { QRCodeSVG } from "qrcode.react";

const MULTI_FRAME_THRESHOLD = 800;
const CHUNK_SIZE = 450;
const MAX_SINGLE_QR_BYTES = 2900;

function shortPayloadId(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36).slice(0, 4).padStart(4, "0");
}

function buildMultiFrames(jsonString) {
  const id = shortPayloadId(jsonString);
  const total = Math.max(1, Math.ceil(jsonString.length / CHUNK_SIZE));
  const frames = [];
  for (let i = 0; i < total; i++) {
    const chunk = jsonString.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
    frames.push(`ZKC|${id}|${i + 1}/${total}|${chunk}`);
  }
  return { id, total, frames };
}

export default function QrDisplay({
  title,
  subtitle,
  payload,
  level = "M",
  size = 240,
  badge,
}) {
  const [copied, setCopied] = useState(false);
  const [showRaw, setShowRaw] = useState(false);

  const jsonString = useMemo(
    () => (typeof payload === "string" ? payload : JSON.stringify(payload)),
    [payload]
  );
  const prettyJson = useMemo(
    () =>
      typeof payload === "string" ? payload : JSON.stringify(payload, null, 2),
    [payload]
  );

  const byteSize = useMemo(
    () => new TextEncoder().encode(jsonString).length,
    [jsonString]
  );
  const needsMultiFrame = jsonString.length > MULTI_FRAME_THRESHOLD;
  const fitsSingleQr = byteSize <= MAX_SINGLE_QR_BYTES;

  const [useMultiFrame, setUseMultiFrame] = useState(needsMultiFrame);
  const [frameIndex, setFrameIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  const [intervalMs, setIntervalMs] = useState(450);

  const multi = useMemo(() => buildMultiFrames(jsonString), [jsonString]);

  // Reset mode & frame when payload changes
  useEffect(() => {
    setUseMultiFrame(jsonString.length > MULTI_FRAME_THRESHOLD);
    setFrameIndex(0);
    setPaused(false);
  }, [jsonString]);

  // Animate frames when in multi-frame mode
  useEffect(() => {
    if (!useMultiFrame || paused || multi.total <= 1) return;
    const timer = setInterval(() => {
      setFrameIndex((prev) => (prev + 1) % multi.total);
    }, intervalMs);
    return () => clearInterval(timer);
  }, [useMultiFrame, paused, intervalMs, multi.total]);

  const activeQrValue = useMultiFrame
    ? multi.frames[frameIndex] || multi.frames[0]
    : jsonString;

  const activeLevel = useMultiFrame ? "L" : level;

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(jsonString);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      const el = document.createElement("textarea");
      el.value = jsonString;
      document.body.appendChild(el);
      el.select();
      document.execCommand("copy");
      document.body.removeChild(el);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  }

  return (
    <div className="qr-box">
      <div className="qr-box-header">
        <div>
          <div className="qr-box-title">{title}</div>
          {subtitle && <div className="muted small">{subtitle}</div>}
        </div>
        <div className="btn-row" style={{ gap: 6 }}>
          {useMultiFrame && (
            <span className="pill pill-online">
              Frame {frameIndex + 1} / {multi.total}
            </span>
          )}
          {badge && <span className="pill pill-zk">{badge}</span>}
        </div>
      </div>

      {useMultiFrame || fitsSingleQr ? (
        <div className="qr-canvas-wrap">
          <QRCodeSVG
            value={activeQrValue}
            size={size}
            level={activeLevel}
            bgColor="#ffffff"
            fgColor="#090b10"
            marginSize={3}
          />
        </div>
      ) : (
        <div className="alert alert-warning" style={{ marginBottom: 12 }}>
          Payload ({byteSize} bytes) exceeds single QR capacity — use
          multi-frame mode or &ldquo;Copy JSON&rdquo;.
        </div>
      )}

      {useMultiFrame && (
        <div className="qr-anim-controls">
          <div className="frame-dots" aria-label="Frame progress">
            {multi.frames.map((_, idx) => (
              <button
                key={idx}
                type="button"
                className={`frame-dot ${idx === frameIndex ? "frame-dot-active" : ""}`}
                onClick={() => {
                  setPaused(true);
                  setFrameIndex(idx);
                }}
                title={`Frame ${idx + 1} of ${multi.total}`}
              >
                {idx + 1}
              </button>
            ))}
          </div>

          <div className="btn-row" style={{ justifyContent: "space-between", alignItems: "center" }}>
            <div className="btn-row" style={{ gap: 6 }}>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() =>
                  setFrameIndex((p) => (p - 1 + multi.total) % multi.total)
                }
                title="Previous frame"
              >
                ◀
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setPaused((p) => !p)}
              >
                {paused ? "▶ Play" : "⏸ Pause"}
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setFrameIndex((p) => (p + 1) % multi.total)}
                title="Next frame"
              >
                ▶
              </button>
            </div>

            <div className="btn-row" style={{ gap: 4 }}>
              {[700, 450, 280].map((ms) => (
                <button
                  key={ms}
                  type="button"
                  className={`btn btn-sm ${
                    intervalMs === ms ? "btn-zk" : "btn-ghost"
                  }`}
                  onClick={() => setIntervalMs(ms)}
                  title={`Frame interval ${ms} ms`}
                >
                  {ms}ms
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      <div className="qr-meta">
        <span className="mono muted small">
          {byteSize} bytes ·{" "}
          {useMultiFrame
            ? `ZKC #${multi.id} (${multi.total} frames)`
            : `Single QR (EC ${activeLevel})`}
        </span>
        <div className="btn-row">
          {needsMultiFrame && fitsSingleQr && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setUseMultiFrame((v) => !v)}
            >
              {useMultiFrame ? "Show Single QR" : "Multi-Frame QR"}
            </button>
          )}
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setShowRaw((v) => !v)}
          >
            {showRaw ? "Hide JSON" : "Show JSON"}
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={handleCopy}
          >
            {copied ? "✓ Copied" : "Copy JSON"}
          </button>
        </div>
      </div>

      {showRaw && <pre className="json-preview">{prettyJson}</pre>}
    </div>
  );
}
