import { registerSW } from "virtual:pwa-register";
import { ALL_PWA_OFFLINE_ASSETS } from "./constants";
import { preloadCircuitAssets } from "./zk";

const MANUAL_CACHE_NAME = "zk-offline-cash-assets-v1";

let swRegistered = false;

export function initPwaRegistration(onStatusChange) {
  if (typeof window === "undefined" || !("serviceWorker" in navigator)) {
    return;
  }

  try {
    registerSW({
      immediate: true,
      onOfflineReady() {
        swRegistered = true;
        if (onStatusChange) onStatusChange();
      },
      onRegisteredSW() {
        swRegistered = true;
        if (onStatusChange) onStatusChange();
      },
    });
  } catch (err) {
    console.warn("PWA SW registration skipped:", err);
  }
}

export async function inspectPwaOfflineStatus() {
  const swSupported =
    typeof navigator !== "undefined" && "serviceWorker" in navigator;
  let swActive = swRegistered;

  if (swSupported) {
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      swActive = Boolean(
        navigator.serviceWorker.controller || reg?.active || swRegistered
      );
    } catch {
      swActive = Boolean(navigator.serviceWorker.controller || swRegistered);
    }
  }

  let cachedAssetCount = 0;
  if (typeof window !== "undefined" && "caches" in window) {
    try {
      const cacheNames = await caches.keys();
      const found = new Set();
      for (const name of cacheNames) {
        const cache = await caches.open(name);
        for (const assetPath of ALL_PWA_OFFLINE_ASSETS) {
          const hit = await cache.match(assetPath, { ignoreSearch: true });
          if (hit) found.add(assetPath);
        }
      }
      cachedAssetCount = found.size;
    } catch {
      cachedAssetCount = 0;
    }
  }

  return {
    swSupported,
    swActive,
    cachedAssetCount,
    totalAssets: ALL_PWA_OFFLINE_ASSETS.length,
    readyForAirplane: cachedAssetCount >= ALL_PWA_OFFLINE_ASSETS.length,
  };
}

/**
 * Explicitly fetches & caches snarkjs.min.js + all 9 circuit files into both
 * Cache Storage and RAM before turning on real Airplane Mode.
 */
export async function warmupOfflineCache() {
  await preloadCircuitAssets();

  if (typeof window !== "undefined" && "caches" in window) {
    const cache = await caches.open(MANUAL_CACHE_NAME);
    for (const assetPath of ALL_PWA_OFFLINE_ASSETS) {
      const res = await fetch(assetPath, { cache: "reload" });
      if (res.ok) {
        await cache.put(assetPath, res.clone());
      }
    }
  }

  return inspectPwaOfflineStatus();
}
