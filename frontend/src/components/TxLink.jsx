import { shortHex } from "../lib/constants";
import { getTxExplorerUrl } from "../lib/rpc";

export default function TxLink({ hash, prefix = "tx: " }) {
  if (!hash) return null;
  const url = getTxExplorerUrl(hash);
  if (!url) {
    return (
      <span className="mono">
        {prefix}
        {shortHex(hash)}
      </span>
    );
  }
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      className="tx-link mono"
      title={`View on BaseScan: ${hash}`}
    >
      {prefix}
      {shortHex(hash)} ↗
    </a>
  );
}
