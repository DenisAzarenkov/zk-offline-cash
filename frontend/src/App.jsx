import { useCallback, useEffect, useMemo, useState } from "react";
import { ACCOUNTS, NETWORKS, shortHex } from "./lib/constants";
import {
  advanceHardhatTime,
  fetchAccountBalances,
  fetchEpochInfo,
  fetchTrustGraphState,
  formatDurationSec,
  formatTxError,
  getActiveNetworkConfig,
  setActiveNetwork,
  setOfflineMode,
  subscribeRpcStats,
} from "./lib/rpc";
import {
  clearNetworkLocalData,
  loadAcceptedChecks,
  loadAliceNotes,
  loadBobHop0Inbox,
  loadBobHopChallenges,
  loadBobIdentity,
  loadChallenges,
  loadEpochParams,
  loadIdTreeLeaves,
  loadKnownIdRoots,
  loadKnownRoots,
  loadSeenNullifiers,
  loadTreeLeaves,
  saveAcceptedChecks,
  saveAliceNotes,
  saveBobHop0Inbox,
  saveBobHopChallenges,
  saveBobIdentity,
  saveChallenges,
  saveEpochParams,
  saveIdTreeLeaves,
  saveKnownIdRoots,
  saveKnownRoots,
  saveSeenNullifiers,
  saveTreeLeaves,
} from "./lib/storage";
import { initTestnetWallet } from "./lib/wallet";
import { preloadCircuitAssets } from "./lib/zk";
import {
  initPwaRegistration,
  inspectPwaOfflineStatus,
  warmupOfflineCache,
} from "./lib/pwa";
import AliceTab from "./components/AliceTab";
import RecipientTab from "./components/RecipientTab";
import TrustGraphTab from "./components/TrustGraphTab";
import TestnetWalletBar from "./components/TestnetWalletBar";
import DemoGuideModal from "./components/DemoGuideModal";

export default function App() {
  const [networkConfig, setNetworkConfig] = useState(() =>
    getActiveNetworkConfig()
  );
  const netKey = networkConfig.key;
  const isLocalhost = networkConfig.isLocalhost;

  const [testnetWallet, setTestnetWallet] = useState(() => initTestnetWallet());
  const [activeTab, setActiveTab] = useState("alice");
  const [showGuide, setShowGuide] = useState(false);
  const [rpcStats, setRpcStats] = useState({
    sent: 0,
    blocked: 0,
    manualOfflineMode: false,
    browserOfflineMode:
      typeof navigator !== "undefined" ? navigator.onLine === false : false,
    offlineMode:
      typeof navigator !== "undefined" ? navigator.onLine === false : false,
  });

  const [wasmReady, setWasmReady] = useState("loading");
  const [pwaStatus, setPwaStatus] = useState({
    swSupported: false,
    swActive: false,
    cachedAssetCount: 0,
    totalAssets: 10,
    readyForAirplane: false,
  });
  const [warmingCache, setWarmingCache] = useState(false);

  const [nodeWarning, setNodeWarning] = useState("");
  const [timeBusy, setTimeBusy] = useState(false);
  const [epochInfo, setEpochInfo] = useState(null);

  const [balances, setBalances] = useState({
    alice: null,
    bob: null,
    charlie: null,
    dave: null,
    self: null,
  });
  const [trustGraphState, setTrustGraphState] = useState(null);

  // Per-network localStorage state
  const [aliceNotes, setAliceNotes] = useState(() => loadAliceNotes(netKey));
  const [treeLeavesCache, setTreeLeavesCache] = useState(() =>
    loadTreeLeaves(netKey)
  );
  const [knownRootsCache, setKnownRootsCache] = useState(() =>
    loadKnownRoots(netKey)
  );
  const [knownIdRootsCache, setKnownIdRootsCache] = useState(() =>
    loadKnownIdRoots(netKey)
  );
  const [challenges, setChallenges] = useState(() => loadChallenges(netKey));
  const [bobIdentity, setBobIdentity] = useState(() => loadBobIdentity(netKey));
  const [idTreeLeavesCache, setIdTreeLeavesCache] = useState(() =>
    loadIdTreeLeaves(netKey)
  );
  const [bobHopChallenges, setBobHopChallenges] = useState(() =>
    loadBobHopChallenges(netKey)
  );
  const [bobHop0Inbox, setBobHop0Inbox] = useState(() =>
    loadBobHop0Inbox(netKey)
  );
  const [epochParams, setEpochParams] = useState(() => loadEpochParams(netKey));
  const [acceptedChecks, setAcceptedChecks] = useState(() =>
    loadAcceptedChecks(netKey)
  );
  const [seenNullifiers, setSeenNullifiers] = useState(() =>
    loadSeenNullifiers(netKey)
  );

  const offlineMode = rpcStats.offlineMode;

  const selfTestnetAccount = useMemo(
    () => ({
      id: "alice",
      name:
        testnetWallet.mode === "metamask"
          ? "Your MetaMask"
          : "Your Burner Wallet",
      role: networkConfig.name,
      address: testnetWallet.address,
    }),
    [testnetWallet, networkConfig.name]
  );

  const reloadLocalStateForNetwork = useCallback((targetNet) => {
    setAliceNotes(loadAliceNotes(targetNet));
    setTreeLeavesCache(loadTreeLeaves(targetNet));
    setKnownRootsCache(loadKnownRoots(targetNet));
    setKnownIdRootsCache(loadKnownIdRoots(targetNet));
    setChallenges(loadChallenges(targetNet));
    setBobIdentity(loadBobIdentity(targetNet));
    setIdTreeLeavesCache(loadIdTreeLeaves(targetNet));
    setBobHopChallenges(loadBobHopChallenges(targetNet));
    setBobHop0Inbox(loadBobHop0Inbox(targetNet));
    setEpochParams(loadEpochParams(targetNet));
    setAcceptedChecks(loadAcceptedChecks(targetNet));
    setSeenNullifiers(loadSeenNullifiers(targetNet));
  }, []);

  const refreshAllBalances = useCallback(async () => {
    if (offlineMode) return;
    const cfg = getActiveNetworkConfig();
    try {
      if (!cfg.deployed) {
        setEpochInfo(null);
        setTrustGraphState(null);
        if (!cfg.isLocalhost) {
          const selfBal = await fetchAccountBalances(testnetWallet.address, 0);
          setBalances((prev) => ({ ...prev, self: selfBal }));
        }
        setNodeWarning(
          `OfflineCash contract is not deployed on ${cfg.name} yet. Run: npx hardhat run scripts/deploy.js --network ${cfg.key}`
        );
        return;
      }

      const ep = await fetchEpochInfo();
      setEpochInfo(ep);
      const nextEpochParams = {
        deployTime: ep.deployTime,
        epochDuration: ep.epochDuration,
        claimWindow: ep.claimWindow,
        withdrawDelay: ep.withdrawDelay,
        noteValueEth: ep.noteValueEth,
        blockTimestamp: ep.blockTimestamp,
        syncedAtLocalSec: Math.floor(Date.now() / 1000),
        syncedAt: new Date().toISOString(),
      };
      setEpochParams(nextEpochParams);
      saveEpochParams(cfg.key, nextEpochParams);

      if (cfg.isLocalhost) {
        const [aliceBal, bobBal, charlieBal, daveBal, graph] =
          await Promise.all([
            fetchAccountBalances(ACCOUNTS.alice.address, ep.currentEpoch),
            fetchAccountBalances(ACCOUNTS.bob.address, ep.currentEpoch),
            fetchAccountBalances(ACCOUNTS.charlie.address, ep.currentEpoch),
            fetchAccountBalances(ACCOUNTS.dave.address, ep.currentEpoch),
            fetchTrustGraphState(ep.currentEpoch),
          ]);
        setBalances({
          alice: aliceBal,
          bob: bobBal,
          charlie: charlieBal,
          dave: daveBal,
          self: null,
        });
        setTrustGraphState(graph);
      } else {
        const [selfBal, graph] = await Promise.all([
          fetchAccountBalances(testnetWallet.address, ep.currentEpoch),
          fetchTrustGraphState(ep.currentEpoch),
        ]);
        setBalances({
          alice: selfBal,
          bob: selfBal,
          charlie: selfBal,
          dave: selfBal,
          self: selfBal,
        });
        setTrustGraphState(graph);
      }
      setNodeWarning("");
    } catch (err) {
      if (!offlineMode) {
        setNodeWarning(
          `Unable to reach RPC for ${cfg.name} (${cfg.rpcUrl}). (${formatTxError(err)})`
        );
      }
    }
  }, [offlineMode, testnetWallet.address]);

  useEffect(() => {
    const unsub = subscribeRpcStats(setRpcStats);
    return unsub;
  }, []);

  useEffect(() => {
    initPwaRegistration(() => {
      inspectPwaOfflineStatus().then(setPwaStatus);
    });
    preloadCircuitAssets()
      .then(() => {
        setWasmReady("ready");
        return inspectPwaOfflineStatus();
      })
      .then(setPwaStatus)
      .catch(() => setWasmReady("error"));
  }, []);

  useEffect(() => {
    if (!offlineMode) {
      refreshAllBalances();
    }
  }, [offlineMode, netKey, testnetWallet.address, refreshAllBalances]);

  async function handleWarmupPwaCache() {
    setWarmingCache(true);
    try {
      const st = await warmupOfflineCache();
      setWasmReady("ready");
      setPwaStatus(st);
    } catch (err) {
      setNodeWarning(`Failed to warm up offline cache: ${formatTxError(err)}`);
    } finally {
      setWarmingCache(false);
    }
  }

  function handleNetworkSwitch(nextKey) {
    const nextCfg = setActiveNetwork(nextKey);
    setNetworkConfig(nextCfg);
    if (!nextCfg.isLocalhost && activeTab === "dave") {
      setActiveTab("alice");
    }
    setEpochInfo(null);
    setTrustGraphState(null);
    setNodeWarning("");
    reloadLocalStateForNetwork(nextKey);
  }

  async function handleTimeTravel(days) {
    setTimeBusy(true);
    try {
      await advanceHardhatTime(days);
      await refreshAllBalances();
    } catch (err) {
      setNodeWarning(formatTxError(err));
    } finally {
      setTimeBusy(false);
    }
  }

  function handleToggleOffline() {
    setOfflineMode(!rpcStats.manualOfflineMode);
  }

  function handleAliceNotesChange(nextNotes) {
    setAliceNotes(nextNotes);
    saveAliceNotes(netKey, nextNotes);
  }

  function handleTreeLeavesChange(nextTree) {
    setTreeLeavesCache(nextTree);
    saveTreeLeaves(netKey, nextTree);
  }

  function handleKnownRootsChange(nextRoots) {
    setKnownRootsCache(nextRoots);
    saveKnownRoots(netKey, nextRoots);
  }

  function handleKnownIdRootsChange(nextIdRoots) {
    setKnownIdRootsCache(nextIdRoots);
    saveKnownIdRoots(netKey, nextIdRoots);
  }

  function handleChallengeCreated(accountId, challenge) {
    const next = { ...challenges, [accountId]: challenge };
    setChallenges(next);
    saveChallenges(netKey, next);
  }

  function handleBobIdentityChange(identity) {
    setBobIdentity(identity);
    saveBobIdentity(netKey, identity);
  }

  function handleIdTreeLeavesChange(nextIdTree) {
    setIdTreeLeavesCache(nextIdTree);
    saveIdTreeLeaves(netKey, nextIdTree);
  }

  function handleBobHopChallengesChange(list) {
    setBobHopChallenges(list);
    saveBobHopChallenges(netKey, list);
  }

  function handleBobHop0InboxChange(list) {
    setBobHop0Inbox(list);
    saveBobHop0Inbox(netKey, list);
  }

  const handleEpochParamsChange = useCallback(
    (nextParams) => {
      setEpochParams(nextParams);
      saveEpochParams(netKey, nextParams);
    },
    [netKey]
  );

  const handleAcceptedChecksChange = useCallback(
    (updater) => {
      setAcceptedChecks((prev) => {
        const next = typeof updater === "function" ? updater(prev) : updater;
        saveAcceptedChecks(netKey, next);
        return next;
      });
    },
    [netKey]
  );

  const handleSeenNullifiersChange = useCallback(
    (updater) => {
      setSeenNullifiers((prev) => {
        const next = typeof updater === "function" ? updater(prev) : updater;
        saveSeenNullifiers(netKey, next);
        return next;
      });
    },
    [netKey]
  );

  function countPendingChecks(tabId, addr) {
    if (!addr) return 0;
    const lower = addr.toLowerCase();
    return acceptedChecks.filter(
      (item) =>
        item.status === "pending" &&
        item.recipient?.toLowerCase() === lower &&
        (!isLocalhost || item.tabId === tabId)
    ).length;
  }

  function handleResetLocalStorage() {
    clearNetworkLocalData(netKey);
    reloadLocalStateForNetwork(netKey);
  }

  const slashCount = trustGraphState?.slashSteps?.length || 0;
  const pwaAllCached = pwaStatus.readyForAirplane && wasmReady === "ready";
  const bobPendingCount = countPendingChecks(
    "bob",
    isLocalhost ? ACCOUNTS.bob.address : selfTestnetAccount.address
  );
  const charliePendingCount = countPendingChecks(
    "charlie",
    isLocalhost ? ACCOUNTS.charlie.address : selfTestnetAccount.address
  );
  const davePendingCount = isLocalhost
    ? countPendingChecks("dave", ACCOUNTS.dave.address)
    : 0;

  const cachedOfflineEpochSummary = useMemo(() => {
    if (epochInfo || !epochParams) return null;
    const nowSec = Math.floor(Date.now() / 1000);
    const estEpoch = Math.max(
      0,
      Math.floor((nowSec - epochParams.deployTime) / epochParams.epochDuration)
    );
    const estEndsAt =
      epochParams.deployTime + (estEpoch + 1) * epochParams.epochDuration;
    return {
      currentEpoch: estEpoch,
      secondsLeftInEpoch: Math.max(0, estEndsAt - nowSec),
    };
  }, [epochInfo, epochParams]);

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-inner">
          <div className="brand">
            <div className="brand-mark">ZK</div>
            <div>
              <h1>Offline ZK Cash · {networkConfig.name}</h1>
              <div className="brand-sub mono">
                {networkConfig.deployed
                  ? `OfflineCash: ${shortHex(networkConfig.offlineCashAddress, 8, 6)}`
                  : "Contract not deployed"}{" "}
                · chainId {networkConfig.chainId} · Note{" "}
                {epochInfo?.noteValueEth || networkConfig.noteValueEth} ETH
              </div>
            </div>
          </div>

          <div className="topbar-controls">
            {/* Interactive Demo Guide */}
            <button
              type="button"
              className="guide-trigger-btn"
              onClick={() => setShowGuide(true)}
              title="Open plain-English explainer and 3 step-by-step sandbox scenarios"
            >
              ? Demo Guide
            </button>

            {/* Network Switcher */}
            <select
              className="network-select mono"
              value={netKey}
              onChange={(e) => handleNetworkSwitch(e.target.value)}
              aria-label="Select network"
            >
              {Object.entries(NETWORKS).map(([key, cfg]) => (
                <option key={key} value={key}>
                  {cfg.name || key} ({cfg.noteValueEth} ETH)
                </option>
              ))}
            </select>

            {/* PWA Offline Cache Status & Warmup Button */}
            <div className="pwa-chip mono">
              <span
                className={`dot ${
                  pwaAllCached
                    ? "dot-emerald"
                    : wasmReady === "ready"
                    ? "dot-zk"
                    : "dot-warn"
                }`}
              />
              <span
                title={`Service Worker: ${pwaStatus.swActive ? "active" : "inactive"} · Cached ZK assets: ${pwaStatus.cachedAssetCount}/${pwaStatus.totalAssets}`}
              >
                PWA:{" "}
                {pwaAllCached
                  ? `OK (${pwaStatus.cachedAssetCount}/${pwaStatus.totalAssets})`
                  : `${pwaStatus.cachedAssetCount}/${pwaStatus.totalAssets}`}
                {pwaStatus.swActive ? " · SW" : ""}
              </span>
              <button
                type="button"
                className="pwa-warmup-btn"
                onClick={handleWarmupPwaCache}
                disabled={warmingCache || rpcStats.browserOfflineMode}
                title="Download and pin all WASM, .zkey, _vkey.json, and snarkjs.min.js files into local cache before enabling Airplane Mode"
              >
                {warmingCache ? "Caching…" : "Warm Up Cache"}
              </button>
            </div>

            {/* RPC Telemetry */}
            <div
              className="telemetry-chip mono"
              title="JSON-RPC request counter"
            >
              <span>RPC: {rpcStats.sent}</span>
              <span className="sep">|</span>
              <span className={rpcStats.blocked > 0 ? "accent-amber" : ""}>
                Blocked: {rpcStats.blocked}
              </span>
            </div>

            {/* Offline Mode Toggle (combined with real navigator.onLine) */}
            <button
              type="button"
              className={`offline-toggle ${
                offlineMode ? "offline-toggle-on" : "offline-toggle-off"
              }`}
              onClick={handleToggleOffline}
            >
              <span className="toggle-indicator" />
              <span>
                {rpcStats.browserOfflineMode
                  ? "✈ AIRPLANE MODE (Offline)"
                  : rpcStats.manualOfflineMode
                  ? "OFFLINE (RPC Blocked)"
                  : "Simulated OFFLINE: OFF"}
              </span>
            </button>

            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={handleResetLocalStorage}
              title={`Clear locally stored notes and caches for ${networkConfig.name}`}
            >
              Reset Cache
            </button>
          </div>
        </div>
      </header>

      <main className="main-container">
        {/* Base Sepolia Mobile Burner / MetaMask Wallet Panel */}
        {!isLocalhost && (
          <TestnetWalletBar
            networkConfig={networkConfig}
            walletState={testnetWallet}
            onWalletChange={(next) => setTestnetWallet(next)}
            balance={balances.self}
            offlineMode={offlineMode}
          />
        )}

        {/* Epoch Bar (+ Hardhat Dev Time-Travel Buttons ONLY on localhost) */}
        <div className="epoch-bar">
          <div className="epoch-info mono">
            <span className="pill pill-zk">
              EPOCH #
              {epochInfo
                ? epochInfo.currentEpoch
                : cachedOfflineEpochSummary
                ? `${cachedOfflineEpochSummary.currentEpoch} (cached)`
                : "—"}
            </span>
            <span>
              Ends in:{" "}
              <strong>
                {epochInfo
                  ? formatDurationSec(epochInfo.secondsLeftInEpoch)
                  : cachedOfflineEpochSummary
                  ? formatDurationSec(
                      cachedOfflineEpochSummary.secondsLeftInEpoch
                    )
                  : "—"}
              </strong>
            </span>
            <span className="sep">|</span>
            <span className="muted">
              {epochInfo
                ? `${isLocalhost ? "EVM time: " : "Chain time: "}${new Date(
                    epochInfo.blockTimestamp * 1000
                  ).toLocaleString()}`
                : epochParams
                ? `Local clock (cached params synced ${new Date(
                    epochParams.syncedAt
                  ).toLocaleTimeString()})`
                : "Epoch params not cached yet"}
            </span>
          </div>

          {isLocalhost ? (
            <div className="btn-row">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => handleTimeTravel(8)}
                disabled={offlineMode || timeBusy}
              >
                ⏩ +8 days (Next Epoch)
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => handleTimeTravel(15)}
                disabled={offlineMode || timeBusy}
              >
                ⏩ +15 days (Expire)
              </button>
            </div>
          ) : (
            <span className="pill pill-online mono">
              Base Sepolia · Explorer: sepolia.basescan.org
            </span>
          )}
        </div>

        {offlineMode && (
          <div className="offline-banner">
            <strong>
              {rpcStats.browserOfflineMode
                ? "✈ REAL BROWSER OFFLINE / AIRPLANE MODE DETECTED:"
                : "SIMULATED OFFLINE MODE ACTIVE:"}
            </strong>{" "}
            all RPC calls are physically blocked. Challenge generation,{" "}
            <code>spendProof</code> / <code>hopProof</code> proving, animated
            multi-frame QR codes, and local WASM verification run 100% without
            internet access!
          </div>
        )}

        {!offlineMode && nodeWarning && (
          <div className="alert alert-danger" style={{ marginBottom: 16 }}>
            {nodeWarning}
          </div>
        )}

        {/* Role Tabs */}
        <nav
          className={`role-tabs ${isLocalhost ? "role-tabs-5" : "role-tabs-4"}`}
          aria-label="Role selector"
        >
          <button
            type="button"
            className={`role-tab ${activeTab === "alice" ? "role-tab-active" : ""}`}
            onClick={() => setActiveTab("alice")}
          >
            <span className="role-name">
              {isLocalhost ? "Alice" : "Payer"}
            </span>
            <span className="role-desc">Hop 0 · mint, timelock, sign</span>
          </button>

          <button
            type="button"
            className={`role-tab ${activeTab === "bob" ? "role-tab-active" : ""}`}
            onClick={() => setActiveTab("bob")}
          >
            <span className="role-name">
              {isLocalhost ? "Bob" : "Forwarder"}
              {bobPendingCount > 0 && (
                <span className="pill pill-zk" style={{ marginLeft: 6 }}>
                  {bobPendingCount} saved
                </span>
              )}
            </span>
            <span className="role-desc">Receive / Forward Hop 1</span>
          </button>

          <button
            type="button"
            className={`role-tab ${activeTab === "charlie" ? "role-tab-active" : ""}`}
            onClick={() => setActiveTab("charlie")}
          >
            <span className="role-name">
              {isLocalhost ? "Charlie" : "Recipient"}
              {charliePendingCount > 0 && (
                <span className="pill pill-zk" style={{ marginLeft: 6 }}>
                  {charliePendingCount} saved
                </span>
              )}
            </span>
            <span className="role-desc">Challenge, WASM verify, redeem</span>
          </button>

          {isLocalhost && (
            <button
              type="button"
              className={`role-tab ${activeTab === "dave" ? "role-tab-active" : ""}`}
              onClick={() => setActiveTab("dave")}
            >
              <span className="role-name">
                Dave
                {davePendingCount > 0 && (
                  <span className="pill pill-zk" style={{ marginLeft: 6 }}>
                    {davePendingCount} saved
                  </span>
                )}
              </span>
              <span className="role-desc">Recipient #3 · Fork / Cascade</span>
            </button>
          )}

          <button
            type="button"
            className={`role-tab ${activeTab === "trust" ? "role-tab-active" : ""}`}
            onClick={() => setActiveTab("trust")}
          >
            <span className="role-name">
              Trust Graph{" "}
              {slashCount > 0 && (
                <span className="pill pill-danger" style={{ marginLeft: 4 }}>
                  {slashCount}
                </span>
              )}
            </span>
            <span className="role-desc">
              {isLocalhost ? "Alice, Bob, Eve, Frank" : "Vouches & timelocks"}
            </span>
          </button>
        </nav>

        <div style={{ display: activeTab === "alice" ? "block" : "none" }}>
          <AliceTab
            key={`alice-${netKey}`}
            account={isLocalhost ? ACCOUNTS.alice : selfTestnetAccount}
            networkConfig={networkConfig}
            offlineMode={offlineMode}
            epochInfo={epochInfo}
            balances={isLocalhost ? balances.alice : balances.self}
            onRefreshBalances={refreshAllBalances}
            notes={aliceNotes}
            onNotesChange={handleAliceNotesChange}
            treeLeavesCache={treeLeavesCache}
            onTreeLeavesChange={handleTreeLeavesChange}
          />
        </div>

        <div style={{ display: activeTab === "bob" ? "block" : "none" }}>
          <RecipientTab
            key={`bob-${netKey}`}
            tabId="bob"
            account={isLocalhost ? ACCOUNTS.bob : selfTestnetAccount}
            networkConfig={networkConfig}
            offlineMode={offlineMode}
            epochInfo={epochInfo}
            epochParams={epochParams}
            onEpochParamsChange={handleEpochParamsChange}
            balances={isLocalhost ? balances.bob : balances.self}
            onRefreshBalances={refreshAllBalances}
            knownRootsCache={knownRootsCache}
            onKnownRootsChange={handleKnownRootsChange}
            knownIdRootsCache={knownIdRootsCache}
            onKnownIdRootsChange={handleKnownIdRootsChange}
            activeChallenge={challenges.bob || null}
            onChallengeCreated={(ch) => handleChallengeCreated("bob", ch)}
            acceptedChecks={acceptedChecks}
            onAcceptedChecksChange={handleAcceptedChecksChange}
            seenNullifiers={seenNullifiers}
            onSeenNullifiersChange={handleSeenNullifiersChange}
            enableForwarder={true}
            bobIdentity={bobIdentity}
            onBobIdentityChange={handleBobIdentityChange}
            idTreeLeavesCache={idTreeLeavesCache}
            onIdTreeLeavesChange={handleIdTreeLeavesChange}
            hopChallenges={bobHopChallenges}
            onHopChallengesChange={handleBobHopChallengesChange}
            hop0Inbox={bobHop0Inbox}
            onHop0InboxChange={handleBobHop0InboxChange}
          />
        </div>

        <div style={{ display: activeTab === "charlie" ? "block" : "none" }}>
          <RecipientTab
            key={`charlie-${netKey}`}
            tabId="charlie"
            account={isLocalhost ? ACCOUNTS.charlie : selfTestnetAccount}
            networkConfig={networkConfig}
            offlineMode={offlineMode}
            epochInfo={epochInfo}
            epochParams={epochParams}
            onEpochParamsChange={handleEpochParamsChange}
            balances={isLocalhost ? balances.charlie : balances.self}
            onRefreshBalances={refreshAllBalances}
            knownRootsCache={knownRootsCache}
            onKnownRootsChange={handleKnownRootsChange}
            knownIdRootsCache={knownIdRootsCache}
            onKnownIdRootsChange={handleKnownIdRootsChange}
            activeChallenge={challenges.charlie || null}
            onChallengeCreated={(ch) => handleChallengeCreated("charlie", ch)}
            acceptedChecks={acceptedChecks}
            onAcceptedChecksChange={handleAcceptedChecksChange}
            seenNullifiers={seenNullifiers}
            onSeenNullifiersChange={handleSeenNullifiersChange}
          />
        </div>

        {isLocalhost && (
          <div style={{ display: activeTab === "dave" ? "block" : "none" }}>
            <RecipientTab
              key={`dave-${netKey}`}
              tabId="dave"
              account={ACCOUNTS.dave}
              networkConfig={networkConfig}
              offlineMode={offlineMode}
              epochInfo={epochInfo}
              epochParams={epochParams}
              onEpochParamsChange={handleEpochParamsChange}
              balances={balances.dave}
              onRefreshBalances={refreshAllBalances}
              knownRootsCache={knownRootsCache}
              onKnownRootsChange={handleKnownRootsChange}
              knownIdRootsCache={knownIdRootsCache}
              onKnownIdRootsChange={handleKnownIdRootsChange}
              activeChallenge={challenges.dave || null}
              onChallengeCreated={(ch) => handleChallengeCreated("dave", ch)}
              acceptedChecks={acceptedChecks}
              onAcceptedChecksChange={handleAcceptedChecksChange}
              seenNullifiers={seenNullifiers}
              onSeenNullifiersChange={handleSeenNullifiersChange}
            />
          </div>
        )}

        <div style={{ display: activeTab === "trust" ? "block" : "none" }}>
          <TrustGraphTab
            key={`trust-${netKey}`}
            networkConfig={networkConfig}
            offlineMode={offlineMode}
            epochInfo={epochInfo}
            graphState={trustGraphState}
            onRefreshAll={refreshAllBalances}
          />
        </div>
      </main>

      {showGuide && (
        <DemoGuideModal
          onClose={() => setShowGuide(false)}
          onJumpToTab={(tabId) => setActiveTab(tabId)}
        />
      )}
    </div>
  );
}
