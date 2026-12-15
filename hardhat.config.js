require("dotenv").config();
require("@nomicfoundation/hardhat-toolbox");

const rawDeployerKey = (process.env.DEPLOYER_PRIVATE_KEY || "").trim();
const baseSepoliaAccounts = rawDeployerKey
  ? [rawDeployerKey.startsWith("0x") ? rawDeployerKey : `0x${rawDeployerKey}`]
  : [];

/** @type import('hardhat/config').HardhatUserConfig */
module.exports = {
  solidity: {
    version: "0.8.24",
    settings: {
      optimizer: {
        enabled: true,
        runs: 200,
      },
    },
  },
  networks: {
    localhost: {
      url: "http://127.0.0.1:8545",
      chainId: 31337,
    },
    baseSepolia: {
      url: process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org",
      chainId: 84532,
      accounts: baseSepoliaAccounts,
    },
  },
  mocha: {
    timeout: 120000,
  },
};
