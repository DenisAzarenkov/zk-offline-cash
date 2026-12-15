import { ethers } from "ethers";
import { loadBurnerPrivateKey, saveBurnerPrivateKey } from "./storage";

let walletState = {
  mode: "burner", // "burner" | "metamask"
  address: null,
  privateKey: null,
};

function ensureBurnerWallet() {
  let pk = loadBurnerPrivateKey();
  let w;
  if (pk) {
    try {
      w = new ethers.Wallet(pk);
    } catch {
      w = null;
    }
  }
  if (!w) {
    w = ethers.Wallet.createRandom();
    saveBurnerPrivateKey(w.privateKey);
  }
  return { address: w.address, privateKey: w.privateKey };
}

export function initTestnetWallet() {
  const burner = ensureBurnerWallet();
  walletState = {
    mode: "burner",
    address: burner.address,
    privateKey: burner.privateKey,
  };
  return { ...walletState };
}

export function getTestnetWalletState() {
  if (!walletState.address) {
    return initTestnetWallet();
  }
  return { ...walletState };
}

export function importBurnerKey(rawInput) {
  const trimmed = String(rawInput || "").trim();
  const normalized = trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`;
  const w = new ethers.Wallet(normalized);
  saveBurnerPrivateKey(w.privateKey);
  walletState = {
    mode: "burner",
    address: w.address,
    privateKey: w.privateKey,
  };
  return { ...walletState };
}

export function createFreshBurnerWallet() {
  const w = ethers.Wallet.createRandom();
  saveBurnerPrivateKey(w.privateKey);
  walletState = {
    mode: "burner",
    address: w.address,
    privateKey: w.privateKey,
  };
  return { ...walletState };
}

export function hasMetaMask() {
  return typeof window !== "undefined" && Boolean(window.ethereum);
}

export async function connectMetaMaskWallet(networkConfig) {
  if (!hasMetaMask()) {
    throw new Error(
      "MetaMask (window.ethereum) not detected. Use the built-in Burner Wallet instead."
    );
  }

  const ethereum = window.ethereum;
  const accounts = await ethereum.request({ method: "eth_requestAccounts" });
  if (!accounts || accounts.length === 0) {
    throw new Error("MetaMask did not return any accounts.");
  }

  const targetChainId = Number(networkConfig?.chainId || 84532);
  const chainIdHex = "0x" + targetChainId.toString(16);

  try {
    await ethereum.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: chainIdHex }],
    });
  } catch (switchErr) {
    if (switchErr?.code === 4902) {
      await ethereum.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: chainIdHex,
            chainName: networkConfig?.name || "Base Sepolia",
            nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
            rpcUrls: [networkConfig?.rpcUrl || "https://sepolia.base.org"],
            blockExplorerUrls: [
              networkConfig?.explorerUrl || "https://sepolia.basescan.org",
            ],
          },
        ],
      });
    } else {
      throw switchErr;
    }
  }

  const normalized = ethers.getAddress(accounts[0]);
  walletState = {
    mode: "metamask",
    address: normalized,
    privateKey: null,
  };
  return { ...walletState };
}

export function switchBackToBurner() {
  return initTestnetWallet();
}

export async function getTestnetEthersSigner(guardedProvider) {
  const state = getTestnetWalletState();
  if (state.mode === "metamask") {
    if (!hasMetaMask()) {
      throw new Error("MetaMask is disconnected.");
    }
    const browserProvider = new ethers.BrowserProvider(window.ethereum);
    return browserProvider.getSigner();
  }
  return new ethers.Wallet(state.privateKey, guardedProvider);
}
