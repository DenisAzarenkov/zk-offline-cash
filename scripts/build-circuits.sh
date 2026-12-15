#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT_DIR"

BUILD_DIR="build"
PTAU_DIR="$BUILD_DIR/ptau"
VERIFIERS_DIR="contracts/verifiers"
FRONTEND_PUBLIC_DIR="frontend/public"
FRONTEND_CIRCUITS_DIR="$FRONTEND_PUBLIC_DIR/circuits"
SNARKJS_CLI="node_modules/snarkjs/build/cli.cjs"
SNARKJS_MIN="node_modules/snarkjs/build/snarkjs.min.js"

PTAU_POWER=13
PTAU_FINAL="$PTAU_DIR/pot${PTAU_POWER}_final.ptau"

mkdir -p "$BUILD_DIR/mint" "$BUILD_DIR/spend" "$BUILD_DIR/hop" "$PTAU_DIR" "$VERIFIERS_DIR" "$FRONTEND_CIRCUITS_DIR"

echo "=== 1. Compiling Circom circuits ==="
circom "circuits/mint.circom" \
  --r1cs --wasm --sym \
  -o "$BUILD_DIR/mint" \
  -l "node_modules"

circom "circuits/spend.circom" \
  --r1cs --wasm --sym \
  -o "$BUILD_DIR/spend" \
  -l "node_modules"

circom "circuits/hop.circom" \
  --r1cs --wasm --sym \
  -o "$BUILD_DIR/hop" \
  -l "node_modules"

echo "=== 2. Preparing Powers of Tau (BN254, 2^${PTAU_POWER} constraints) ==="
if [ ! -f "$PTAU_FINAL" ]; then
  node "$SNARKJS_CLI" powersoftau new bn128 "$PTAU_POWER" "$PTAU_DIR/pot${PTAU_POWER}_0000.ptau" -v
  node "$SNARKJS_CLI" powersoftau contribute \
    "$PTAU_DIR/pot${PTAU_POWER}_0000.ptau" \
    "$PTAU_DIR/pot${PTAU_POWER}_0001.ptau" \
    --name="Local prototype contribution" \
    -v \
    -e="zk-offline-cash-ptau-entropy-1"
  node "$SNARKJS_CLI" powersoftau prepare phase2 \
    "$PTAU_DIR/pot${PTAU_POWER}_0001.ptau" \
    "$PTAU_FINAL" \
    -v
else
  echo "Reusing existing Powers of Tau: $PTAU_FINAL"
fi

setup_circuit() {
  local NAME="$1"
  local CONTRACT_NAME="$2"
  local CIRCUIT_DIR="$BUILD_DIR/$NAME"
  local VERIFIER_PATH="$VERIFIERS_DIR/${CONTRACT_NAME}.sol"
  local VKEY_PATH="$CIRCUIT_DIR/${NAME}_vkey.json"

  echo "=== 3. Groth16 setup, verifier & browser export for $NAME ==="
  node "$SNARKJS_CLI" groth16 setup \
    "$CIRCUIT_DIR/${NAME}.r1cs" \
    "$PTAU_FINAL" \
    "$CIRCUIT_DIR/${NAME}_0000.zkey"

  node "$SNARKJS_CLI" zkey contribute \
    "$CIRCUIT_DIR/${NAME}_0000.zkey" \
    "$CIRCUIT_DIR/${NAME}_final.zkey" \
    --name="${NAME} contribution" \
    -v \
    -e="zk-offline-cash-${NAME}-zkey-entropy"

  node "$SNARKJS_CLI" zkey export verificationkey \
    "$CIRCUIT_DIR/${NAME}_final.zkey" \
    "$VKEY_PATH"

  node "$SNARKJS_CLI" zkey export solidityverifier \
    "$CIRCUIT_DIR/${NAME}_final.zkey" \
    "$VERIFIER_PATH"

  # Rename contract Groth16Verifier -> MintVerifier / SpendVerifier / HopVerifier to avoid name collisions
  node -e '
    const fs = require("fs");
    const [filePath, contractName] = process.argv.slice(1);
    const src = fs.readFileSync(filePath, "utf8");
    const updated = src.replace(/contract\s+Groth16Verifier\b/g, `contract ${contractName}`);
    if (src === updated) {
      throw new Error(`Expected Groth16Verifier in ${filePath}`);
    }
    fs.writeFileSync(filePath, updated, "utf8");
  ' "$VERIFIER_PATH" "$CONTRACT_NAME"

  # Copy browser artifacts for WASM proving and offline verification
  cp "$CIRCUIT_DIR/${NAME}_js/${NAME}.wasm" "$FRONTEND_CIRCUITS_DIR/${NAME}.wasm"
  cp "$CIRCUIT_DIR/${NAME}_final.zkey" "$FRONTEND_CIRCUITS_DIR/${NAME}_final.zkey"
  cp "$VKEY_PATH" "$FRONTEND_CIRCUITS_DIR/${NAME}_vkey.json"

  echo "Exported $VERIFIER_PATH (contract $CONTRACT_NAME) and browser artifacts to $FRONTEND_CIRCUITS_DIR/"
}

setup_circuit "mint" "MintVerifier"
setup_circuit "spend" "SpendVerifier"
setup_circuit "hop" "HopVerifier"

echo "=== 4. Copying snarkjs browser bundle ==="
cp "$SNARKJS_MIN" "$FRONTEND_PUBLIC_DIR/snarkjs.min.js"

echo "=== Done! All circuits, Solidity verifiers, and frontend artifacts are ready ==="
