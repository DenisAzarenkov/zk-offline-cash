import contractsConfig from "../contracts.json";

export const R =
  21888242871839275222246405745257275088548364400416034343698204186575808495617n;

export const MERKLE_DEPTH = contractsConfig.merkleDepth || 8;
export const MAX_LEAVES = 1 << MERKLE_DEPTH;

export const NETWORKS = contractsConfig.networks || {};
export const DEFAULT_NETWORK = contractsConfig.defaultNetwork || "localhost";
export const OFFLINE_CASH_ABI = contractsConfig.abi || [];

// PUBLIC TEST KEYS ONLY (Hardhat localhost chainId 31337 sandbox).
// These are the well-known deterministic Hardhat default accounts (#0..#5) derived from
// the public mnemonic "test test test test test test test test test test test junk".
// They hold NO real funds and are never used on Base Sepolia or any live network.
export const ACCOUNTS = {
  alice: {
    id: "alice",
    name: "Alice",
    role: "Payer",
    address: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
    privateKey:
      "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  },
  bob: {
    id: "bob",
    name: "Bob",
    role: "Recipient #1 / Forwarder",
    address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
    privateKey:
      "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  },
  charlie: {
    id: "charlie",
    name: "Charlie",
    role: "Recipient #2",
    address: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
    privateKey:
      "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  },
  dave: {
    id: "dave",
    name: "Dave",
    role: "Recipient #3",
    address: "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
    privateKey:
      "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  },
  eve: {
    id: "eve",
    name: "Eve",
    role: "Depth-1 Guarantor",
    address: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65",
    privateKey:
      "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
  },
  frank: {
    id: "frank",
    name: "Frank",
    role: "Depth-2 Guarantor",
    address: "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc",
    privateKey:
      "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
  },
};

export const CIRCUIT_URLS = {
  mintWasm: "/circuits/mint.wasm",
  mintZkey: "/circuits/mint_final.zkey",
  mintVkey: "/circuits/mint_vkey.json",
  spendWasm: "/circuits/spend.wasm",
  spendZkey: "/circuits/spend_final.zkey",
  spendVkey: "/circuits/spend_vkey.json",
  hopWasm: "/circuits/hop.wasm",
  hopZkey: "/circuits/hop_final.zkey",
  hopVkey: "/circuits/hop_vkey.json",
};

export const ALL_PWA_OFFLINE_ASSETS = [
  "/snarkjs.min.js",
  CIRCUIT_URLS.mintWasm,
  CIRCUIT_URLS.mintZkey,
  CIRCUIT_URLS.mintVkey,
  CIRCUIT_URLS.spendWasm,
  CIRCUIT_URLS.spendZkey,
  CIRCUIT_URLS.spendVkey,
  CIRCUIT_URLS.hopWasm,
  CIRCUIT_URLS.hopZkey,
  CIRCUIT_URLS.hopVkey,
];

export function findAccountByAddress(address, selfAddress = null) {
  if (!address) return null;
  const lower = address.toLowerCase();
  if (selfAddress && selfAddress.toLowerCase() === lower) {
    return { id: "self", name: "You (active wallet)", role: "Your address", address: selfAddress };
  }
  return (
    Object.values(ACCOUNTS).find((acc) => acc.address.toLowerCase() === lower) ||
    null
  );
}

export function shortHex(str, left = 8, right = 6) {
  if (!str) return "";
  const s = String(str);
  if (s.length <= left + right + 3) return s;
  return `${s.slice(0, left)}…${s.slice(-right)}`;
}
