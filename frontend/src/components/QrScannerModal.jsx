import { useEffect, useId, useRef, useState } from "react";
import { Html5Qrcode } from "html5-qrcode";

function parseZkcFrame(text) {
  if (!text || !text.startsWith("ZKC|")) return null;
  const p1 = text.indexOf("|");
  const p2 = text.indexOf("|", p1 + 1);
  const p3 = text.indexOf("|", p2 + 1);
  if (p1 < 0 || p2 < 0 || p3 < 0) return null;

  const id = text.slice(p1 + 1, p2);
  const meta = text.slice(p2 + 1, p3);
  const slash = meta.indexOf("/");
  if (slash < 0) return null;

  const index = Number(meta.slice(0, slash));
  const total = Number(meta.slice(slash + 1));
  const chunk = text.slice(p3 + 1);

  if (
    !id ||
    !Number.isInteger(index) ||
    !Number.isInteger(total) ||
    index < 1 ||
    total < 1 ||
    index > total
  ) {
    return null;
  }

  return { id, index, total, chunk };
}

export default function QrScannerModal({ title, onScan, onClose }) {
  const rawId = useId();
  const readerId = `qr-reader-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const scannerRef = useRef(null);
  const runningRef = useRef(false);
  const finishedRef = useRef(false);
  const fileInputRef = useRef(null);
  const assemblyRef = useRef({ id: null, total: 0, chunks: new Map() });

  const [cameraActive, setCameraActive] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState(
    'Click "Enable Rear Camera" or upload a QR image'
  );
  const [multiProgress, setMultiProgress] = useState(null);

  const isSecure =
    typeof window === "undefined" ? true : Boolean(window.isSecureContext);

  async function stopCamera() {
    if (scannerRef.current && runningRef.current) {
      runningRef.current = false;
      try {
        await scannerRef.current.stop();
      } catch {
        // Ignore stop errors if already stopped
      }
    }
    setCameraActive(false);
  }

  useEffect(() => {
    const instance = new Html5Qrcode(readerId);
    scannerRef.current = instance;

    return () => {
      const s = scannerRef.current;
      if (s) {
        const cleanup = async () => {
          if (runningRef.current) {
            runningRef.current = false;
            try {
              await s.stop();
            } catch {
              // ignore
            }
          }
          try {
            s.clear();
          } catch {
            // ignore
          }
        };
        cleanup();
      }
    };
  }, [readerId]);

  async function handleDecodedText(decodedText) {
    if (finishedRef.current) return;

    const frame = parseZkcFrame(decodedText);
    if (!frame) {
      // Standard single-frame QR
      finishedRef.current = true;
      await stopCamera();
      onScan(decodedText);
      onClose();
      return;
    }

    // Multi-frame ZKC|<id>|<index>/<total>|<chunk>
    const state = assemblyRef.current;
    if (state.id !== frame.id || state.total !== frame.total) {
      state.id = frame.id;
      state.total = frame.total;
      state.chunks = new Map();
    }

    if (!state.chunks.has(frame.index)) {
      state.chunks.set(frame.index, frame.chunk);
      const receivedList = Array.from(state.chunks.keys()).sort((a, b) => a - b);
      setMultiProgress({
        id: frame.id,
        received: receivedList,
        total: frame.total,
      });
      setStatus(
        `Collected ${receivedList.length} of ${frame.total} frames (ZKC #${frame.id})…`
      );
    }

    if (state.chunks.size === state.total) {
      finishedRef.current = true;
      let assembled = "";
      for (let i = 1; i <= state.total; i++) {
        assembled += state.chunks.get(i) || "";
      }
      await stopCamera();
      onScan(assembled);
      onClose();
    }
  }

  async function startCamera() {
    setError("");
    finishedRef.current = false;
    assemblyRef.current = { id: null, total: 0, chunks: new Map() };
    setMultiProgress(null);

    if (!isSecure) {
      setError(
        "Camera access on mobile browsers is blocked without HTTPS (open the PWA over HTTPS or localhost). You can upload a QR screenshot or paste JSON manually."
      );
      return;
    }

    setStatus("Requesting rear camera access…");
    try {
      await stopCamera();
      const s = scannerRef.current;
      if (!s) return;

      const qrConfig = {
        fps: 12,
        qrbox: { width: 260, height: 260 },
        aspectRatio: 1.0,
      };

      try {
        // Explicitly request rear camera for smartphones
        await s.start(
          { facingMode: "environment" },
          qrConfig,
          (text) => handleDecodedText(text),
          () => {}
        );
      } catch {
        // Fallback to any available camera (e.g. laptop front webcam)
        const cameras = await Html5Qrcode.getCameras();
        if (!cameras || cameras.length === 0) {
          throw new Error("No cameras detected on this device.");
        }
        const backCam =
          cameras.find((c) => /back|rear|environment/i.test(c.label)) ||
          cameras[cameras.length - 1];
        await s.start(
          backCam.id,
          qrConfig,
          (text) => handleDecodedText(text),
          () => {}
        );
      }

      runningRef.current = true;
      setCameraActive(true);
      setStatus("Point camera at a static or animated QR code");
    } catch (err) {
      setError(
        `Failed to start camera: ${err?.message || err}. Check browser permissions or upload a QR photo below.`
      );
      setStatus("Camera unavailable");
    }
  }

  async function handleFileUpload(e) {
    const file = e.target.files?.[0];
    if (!file || !scannerRef.current) return;
    setError("");
    setStatus("Decoding QR code from image…");
    try {
      await stopCamera();
      const decodedText = await scannerRef.current.scanFile(file, false);
      await handleDecodedText(decodedText);
    } catch (err) {
      setError(`Could not decode QR code from image: ${err?.message || err}`);
      setStatus("Decode failed");
    } finally {
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
    }
  }

  async function handleClose() {
    await stopCamera();
    onClose();
  }

  return (
    <div className="modal-backdrop" onClick={handleClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3>{title || "Scan QR Code"}</h3>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={handleClose}
          >
            ✕
          </button>
        </div>

        {!isSecure && (
          <div className="alert alert-warning" style={{ marginBottom: 10 }}>
            This page is opened over insecure HTTP — mobile browsers block
            camera access without HTTPS. Use an HTTPS host/tunnel or click
            &ldquo;Upload QR Image&rdquo;.
          </div>
        )}

        <div id={readerId} className="qr-reader-viewport" />

        {multiProgress && (
          <div className="multi-scan-progress">
            <div className="small">
              <strong>
                Collected {multiProgress.received.length} of{" "}
                {multiProgress.total} frames…
              </strong>{" "}
              <span className="mono muted">(ZKC #{multiProgress.id})</span>
            </div>
            <div className="frame-dots" style={{ marginTop: 6 }}>
              {Array.from({ length: multiProgress.total }, (_, i) => i + 1).map(
                (num) => {
                  const caught = multiProgress.received.includes(num);
                  return (
                    <span
                      key={num}
                      className={`frame-dot ${caught ? "frame-dot-caught" : ""}`}
                    >
                      {caught ? "✓" : num}
                    </span>
                  );
                }
              )}
            </div>
          </div>
        )}

        <div className="muted small" style={{ marginTop: 8 }}>
          {status}
        </div>
        {error && <div className="alert alert-danger">{error}</div>}

        <div className="btn-row" style={{ marginTop: 14 }}>
          {!cameraActive ? (
            <button
              type="button"
              className="btn btn-primary"
              onClick={startCamera}
            >
              📷 Enable Rear Camera
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={stopCamera}
            >
              Stop Camera
            </button>
          )}

          <label className="btn btn-secondary file-label">
            Upload QR Image
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              onChange={handleFileUpload}
              hidden
            />
          </label>
        </div>
      </div>
    </div>
  );
}
