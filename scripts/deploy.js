const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const { poseidonContract } = require("circomlibjs");

const NETWORK_DEFAULTS = {
  localhost: {
    name: "Localhost Hardhat",
    chainId: 31337,
    rpcUrl: "http://127.0.0.1:8545",
    explorerUrl: "",
    noteValueEth: "0.01",
    noteValueWei: "10000000000000000",
    deployBlock: 0,
    deployedAt: null,
    addresses: {
      Poseidon2: "",
      MintVerifier: "",
      SpendVerifier: "",
      HopVerifier: "",
      OfflineCash: "",
    },
  },
  baseSepolia: {
    name: "Base Sepolia",
    chainId: 84532,
    rpcUrl: process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org",
    explorerUrl: "https://sepolia.basescan.org",
    noteValueEth: "0.001",
    noteValueWei: "1000000000000000",
    deployBlock: 0,
    deployedAt: null,
    addresses: {
      Poseidon2: "",
      MintVerifier: "",
      SpendVerifier: "",
      HopVerifier: "",
      OfflineCash: "",
    },
  },
};

async function main() {
  const networkName = hre.network.name;
  const [deployer] = await hre.ethers.getSigners();
  const network = await hre.ethers.provider.getNetwork();

  const noteValueEth = networkName === "baseSepolia" ? "0.001" : "0.01";
  const noteValueWei = hre.ethers.parseEther(noteValueEth);

  console.log(`Deploying v0.5+ contracts with account: ${deployer.address}`);
  console.log(`Network: ${networkName} (chainId=${network.chainId})`);
  console.log(`Configured NOTE_VALUE: ${noteValueEth} ETH (${noteValueWei.toString()} wei)`);

  // 1. Deploy real PoseidonT3 (Poseidon(2)) bytecode directly from circomlibjs
  const poseidon2Abi = poseidonContract.generateABI(2);
  const poseidon2Bytecode = poseidonContract.createCode(2);
  const Poseidon2Factory = new hre.ethers.ContractFactory(
    poseidon2Abi,
    poseidon2Bytecode,
    deployer
  );
  const poseidon2 = await Poseidon2Factory.deploy();
  await poseidon2.waitForDeployment();
  const poseidon2Address = await poseidon2.getAddress();
  console.log(`PoseidonT3 (Poseidon2) deployed to: ${poseidon2Address}`);

  // 2. Deploy Groth16 Verifiers (Mint, Spend, Hop)
  const MintVerifier = await hre.ethers.getContractFactory("MintVerifier");
  const mintVerifier = await MintVerifier.deploy();
  await mintVerifier.waitForDeployment();
  const mintVerifierAddress = await mintVerifier.getAddress();
  console.log(`MintVerifier deployed to:           ${mintVerifierAddress}`);

  const SpendVerifier = await hre.ethers.getContractFactory("SpendVerifier");
  const spendVerifier = await SpendVerifier.deploy();
  await spendVerifier.waitForDeployment();
  const spendVerifierAddress = await spendVerifier.getAddress();
  console.log(`SpendVerifier deployed to:          ${spendVerifierAddress}`);

  const HopVerifier = await hre.ethers.getContractFactory("HopVerifier");
  const hopVerifier = await HopVerifier.deploy();
  await hopVerifier.waitForDeployment();
  const hopVerifierAddress = await hopVerifier.getAddress();
  console.log(`HopVerifier deployed to:            ${hopVerifierAddress}`);

  // 3. Deploy OfflineCash with configurable NOTE_VALUE
  const OfflineCash = await hre.ethers.getContractFactory("OfflineCash");
  const offlineCash = await OfflineCash.deploy(
    mintVerifierAddress,
    spendVerifierAddress,
    hopVerifierAddress,
    poseidon2Address,
    noteValueWei
  );
  await offlineCash.waitForDeployment();
  const offlineCashAddress = await offlineCash.getAddress();

  const deployTx = offlineCash.deploymentTransaction();
  const deployReceipt = deployTx ? await deployTx.wait() : null;
  const deployBlock = deployReceipt
    ? Number(deployReceipt.blockNumber)
    : Number(await hre.ethers.provider.getBlockNumber());

  console.log(`OfflineCash deployed to:            ${offlineCashAddress} (block #${deployBlock})`);

  const offlineCashArtifact = await hre.artifacts.readArtifact("OfflineCash");
  const outPath = path.join(__dirname, "..", "frontend", "src", "contracts.json");

  // Merge with existing multi-network config so deploying to one network never wipes the other
  let existing = {};
  if (fs.existsSync(outPath)) {
    try {
      existing = JSON.parse(fs.readFileSync(outPath, "utf8"));
    } catch {
      existing = {};
    }
  }

  const mergedNetworks = {
    localhost: { ...NETWORK_DEFAULTS.localhost },
    baseSepolia: { ...NETWORK_DEFAULTS.baseSepolia },
    ...(existing.networks || {}),
  };

  const rpcUrl =
    networkName === "baseSepolia"
      ? process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org"
      : hre.network.config?.url || "http://127.0.0.1:8545";

  mergedNetworks[networkName] = {
    name:
      NETWORK_DEFAULTS[networkName]?.name ||
      (networkName === "baseSepolia" ? "Base Sepolia" : networkName),
    chainId: Number(network.chainId),
    rpcUrl,
    explorerUrl:
      NETWORK_DEFAULTS[networkName]?.explorerUrl ??
      (networkName === "baseSepolia" ? "https://sepolia.basescan.org" : ""),
    noteValueWei: noteValueWei.toString(),
    noteValueEth,
    deployBlock,
    deployedAt: new Date().toISOString(),
    addresses: {
      Poseidon2: poseidon2Address,
      MintVerifier: mintVerifierAddress,
      SpendVerifier: spendVerifierAddress,
      HopVerifier: hopVerifierAddress,
      OfflineCash: offlineCashAddress,
    },
  };

  const output = {
    version: "0.6.0",
    merkleDepth: 8,
    defaultNetwork: networkName,
    networks: mergedNetworks,
    abi: offlineCashArtifact.abi,
  };

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(output, null, 2) + "\n", "utf8");
  console.log(`Merged network "${networkName}" into ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
