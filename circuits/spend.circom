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

template Spend(levels) {
    // Private inputs
    signal input s;
    signal input a;
    signal input b;
    signal input pathElements[levels];
    signal input pathIndices[levels];

    // Public inputs
    signal input root;
    signal input nullifier;
    signal input x;
    signal input y;

    // 1. Recompute note commitment C = Poseidon(3)([s, a, b])
    component noteHasher = Poseidon(3);
    noteHasher.inputs[0] <== s;
    noteHasher.inputs[1] <== a;
    noteHasher.inputs[2] <== b;

    signal C;
    C <== noteHasher.out;

    // 2. Verify nullifier = Poseidon(2)([s, C])
    component nullifierHasher = Poseidon(2);
    nullifierHasher.inputs[0] <== s;
    nullifierHasher.inputs[1] <== C;
    nullifierHasher.out === nullifier;

    // 3. Verify Merkle path from leaf C up to root (8 levels of Poseidon(2))
    component selectors[levels];
    component hashers[levels];
    signal levelHashes[levels + 1];
    levelHashes[0] <== C;

    for (var i = 0; i < levels; i++) {
        selectors[i] = DualMux();
        selectors[i].in[0] <== levelHashes[i];
        selectors[i].in[1] <== pathElements[i];
        selectors[i].s <== pathIndices[i];

        hashers[i] = Poseidon(2);
        hashers[i].inputs[0] <== selectors[i].out[0];
        hashers[i].inputs[1] <== selectors[i].out[1];

        levelHashes[i + 1] <== hashers[i].out;
    }

    levelHashes[levels] === root;

    // 4. Verify identity-binding linear equation a * x + b === y (mod R)
    a * x + b === y;
}

component main {public [root, nullifier, x, y]} = Spend(8);
