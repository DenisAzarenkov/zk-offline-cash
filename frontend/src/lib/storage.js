const GLOBAL_KEYS = {
  selectedNetwork: "zk_offline_cash_selected_network_v6",
  burnerPrivateKey: "zk_offline_cash_burner_pk_v6",
};

function netKey(network, suffix) {
  return `zk_offline_cash_${network}_${suffix}_v6`;
}

function safeRead(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function safeWrite(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (err) {
    console.error(`Failed to write localStorage key ${key}:`, err);
  }
}

export function loadSelectedNetwork(fallback) {
  const saved = safeRead(GLOBAL_KEYS.selectedNetwork, null);
  return saved || fallback;
}

export function saveSelectedNetwork(network) {
  safeWrite(GLOBAL_KEYS.selectedNetwork, network);
}

export function loadBurnerPrivateKey() {
  try {
    return localStorage.getItem(GLOBAL_KEYS.burnerPrivateKey) || null;
  } catch {
    return null;
  }
}

export function saveBurnerPrivateKey(pk) {
  try {
    localStorage.setItem(GLOBAL_KEYS.burnerPrivateKey, pk);
  } catch (err) {
    console.error("Failed to save burner private key:", err);
  }
}

export function loadAliceNotes(network) {
  return safeRead(netKey(network, "alice_notes"), []);
}

export function saveAliceNotes(network, notes) {
  safeWrite(netKey(network, "alice_notes"), notes);
}

export function loadTreeLeaves(network) {
  return safeRead(netKey(network, "tree_leaves"), { syncedAt: null, byEpoch: {} });
}

export function saveTreeLeaves(network, treeCache) {
  safeWrite(netKey(network, "tree_leaves"), treeCache);
}

export function loadKnownRoots(network) {
  return safeRead(netKey(network, "known_roots"), { syncedAt: null, roots: [] });
}

export function saveKnownRoots(network, rootsCache) {
  safeWrite(netKey(network, "known_roots"), rootsCache);
}

export function loadChallenges(network) {
  return safeRead(netKey(network, "challenges"), {});
}

export function saveChallenges(network, challenges) {
  safeWrite(netKey(network, "challenges"), challenges);
}

export function loadBobIdentity(network) {
  return safeRead(netKey(network, "bob_identity"), null);
}

export function saveBobIdentity(network, identity) {
  safeWrite(netKey(network, "bob_identity"), identity);
}

export function loadIdTreeLeaves(network) {
  return safeRead(netKey(network, "id_tree_leaves"), { syncedAt: null, byEpoch: {} });
}

export function saveIdTreeLeaves(network, idTreeCache) {
  safeWrite(netKey(network, "id_tree_leaves"), idTreeCache);
}

export function loadKnownIdRoots(network) {
  return safeRead(netKey(network, "known_id_roots"), { syncedAt: null, roots: [] });
}

export function saveKnownIdRoots(network, idRootsCache) {
  safeWrite(netKey(network, "known_id_roots"), idRootsCache);
}

export function loadBobHopChallenges(network) {
  return safeRead(netKey(network, "bob_hop_challenges"), []);
}

export function saveBobHopChallenges(network, list) {
  safeWrite(netKey(network, "bob_hop_challenges"), list);
}

export function loadBobHop0Inbox(network) {
  return safeRead(netKey(network, "bob_hop0_inbox"), []);
}

export function saveBobHop0Inbox(network, list) {
  safeWrite(netKey(network, "bob_hop0_inbox"), list);
}

export function loadEpochParams(network) {
  return safeRead(netKey(network, "epoch_params"), null);
}

export function saveEpochParams(network, params) {
  safeWrite(netKey(network, "epoch_params"), params);
}

export function loadAcceptedChecks(network) {
  return safeRead(netKey(network, "accepted_checks"), []);
}

export function saveAcceptedChecks(network, list) {
  safeWrite(netKey(network, "accepted_checks"), list);
}

export function loadSeenNullifiers(network) {
  return safeRead(netKey(network, "seen_nullifiers"), {});
}

export function saveSeenNullifiers(network, map) {
  safeWrite(netKey(network, "seen_nullifiers"), map);
}

export function clearNetworkLocalData(network) {
  const suffixes = [
    "alice_notes",
    "tree_leaves",
    "known_roots",
    "challenges",
    "bob_identity",
    "id_tree_leaves",
    "known_id_roots",
    "bob_hop_challenges",
    "bob_hop0_inbox",
    "epoch_params",
    "accepted_checks",
    "seen_nullifiers",
  ];
  suffixes.forEach((s) => localStorage.removeItem(netKey(network, s)));
}
