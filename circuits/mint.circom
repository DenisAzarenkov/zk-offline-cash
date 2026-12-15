pragma circom 2.0.0;

include "../node_modules/circomlib/circuits/poseidon.circom";

template Mint() {
    // Private inputs
    signal input s;
    signal input a;

    // Public inputs
    signal input b;
    signal input C;

    component hasher = Poseidon(3);
    hasher.inputs[0] <== s;
    hasher.inputs[1] <== a;
    hasher.inputs[2] <== b;

    hasher.out === C;
}

component main {public [b, C]} = Mint();
