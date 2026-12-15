pragma circom 2.0.0;

include "../node_modules/circomlib/circuits/poseidon.circom";

template DualMux() {
    signal input in[2];
    signal input s;
    signal output out[2];

    // Enforce binary selector: s in {0, 1}
    s * (1 - s) === 0;

    // s == 0 -> [in[0], in[1]] (current node is left child)
    // s == 1 -> [in[1], in[0]] (current node is right child)
    out[0] <== (in[1] - in[0]) * s + in[0];
    out[1] <== (in[0] - in[1]) * s + in[1];
}

template Hop(levels) {
    // Private inputs
    signal input idSecret;
    signal input idSalt;
    signal input b1;
    signal input idPathElements[levels];
    signal input idPathIndices[levels];
    signal input hopSalt;
    signal input a1;

    // Public inputs
    signal input idRoot;
    signal input hopCommit;
    signal input x1;
    signal input y1;

    // 1. Recompute registered identity leaf: idCommit = Poseidon(3)([idSecret, idSalt, b1])
    component idHasher = Poseidon(3);
    idHasher.inputs[0] <== idSecret;
    idHasher.inputs[1] <== idSalt;
    idHasher.inputs[2] <== b1;

    signal idCommit;
    idCommit <== idHasher.out;

    // 2. Verify Merkle path from idCommit up to idRoot (8 levels of Poseidon(2))
    component selectors[levels];
    component hashers[levels];
    signal levelHashes[levels + 1];
    levelHashes[0] <== idCommit;

    for (var i = 0; i < levels; i++) {
        selectors[i] = DualMux();
        selectors[i].in[0] <== levelHashes[i];
        selectors[i].in[1] <== idPathElements[i];
        selectors[i].s <== idPathIndices[i];

        hashers[i] = Poseidon(2);
        hashers[i].inputs[0] <== selectors[i].out[0];
        hashers[i].inputs[1] <== selectors[i].out[1];

        levelHashes[i + 1] <== hashers[i].out;
    }

    levelHashes[levels] === idRoot;

    // 3. Verify ephemeral one-time hop commitment: Poseidon(3)([hopSalt, a1, b1]) === hopCommit
    component hopHasher = Poseidon(3);
    hopHasher.inputs[0] <== hopSalt;
    hopHasher.inputs[1] <== a1;
    hopHasher.inputs[2] <== b1;
    hopHasher.out === hopCommit;

    // 4. Verify identity-binding linear equation for Hop 1: a1 * x1 + b1 === y1 (mod R)
    a1 * x1 + b1 === y1;
}

component main {public [idRoot, hopCommit, x1, y1]} = Hop(8);
