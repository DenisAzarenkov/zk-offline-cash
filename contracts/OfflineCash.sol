// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IPoseidon2 {
    function poseidon(uint256[2] calldata input) external pure returns (uint256);
}

interface IMintVerifier {
    function verifyProof(
        uint256[2] calldata _pA,
        uint256[2][2] calldata _pB,
        uint256[2] calldata _pC,
        uint256[2] calldata _pubSignals
    ) external view returns (bool);
}

interface ISpendVerifier {
    function verifyProof(
        uint256[2] calldata _pA,
        uint256[2][2] calldata _pB,
        uint256[2] calldata _pC,
        uint256[4] calldata _pubSignals
    ) external view returns (bool);
}

interface IHopVerifier {
    function verifyProof(
        uint256[2] calldata _pA,
        uint256[2][2] calldata _pB,
        uint256[2] calldata _pC,
        uint256[4] calldata _pubSignals
    ) external view returns (bool);
}

/// @title OfflineCash (v0.5)
/// @notice Anonymous Chaumian offline cash protocol with:
///         - Per-epoch Depth-8 Poseidon Incremental Merkle Trees for notes & identities (v0.5)
///         - Web of Trust vouching graph (Depth 2) & multi-spend cascading slashing (v0.3)
///         - 2-hop anonymous offline chaining (Alice -> Bob -> Charlie) with Hop 0/1 fork attribution (v0.4)
///         - Anti-frontrunning 14-day timelocks on bond withdrawals and vouch reductions (v0.5).
contract OfflineCash {
    /// @notice BN254 scalar field order.
    uint256 public constant R =
        21888242871839275222246405745257275088548364400416034343698204186575808495617;

    /// @notice Fixed note denomination configured at deploy time (e.g. 0.01 ETH localhost / 0.001 ETH Base Sepolia).
    uint256 public immutable NOTE_VALUE;

    /// @notice Incremental Merkle tree depth (2^8 = 256 leaves per epoch).
    uint32 public constant DEPTH = 8;
    uint32 public constant MAX_LEAVES = uint32(1 << 8);

    /// @notice Maximum number of direct guarantors per borrower.
    uint256 public constant MAX_GUARANTORS = 8;

    /// @notice Epoch & timelock timing parameters (v0.5).
    uint256 public constant EPOCH_DURATION = 7 days;
    uint256 public constant CLAIM_WINDOW = 7 days;
    uint256 public constant WITHDRAW_DELAY = EPOCH_DURATION + CLAIM_WINDOW; // 14 days

    IMintVerifier public immutable mintVerifier;
    ISpendVerifier public immutable spendVerifier;
    IHopVerifier public immutable hopVerifier;
    IPoseidon2 public immutable poseidon2;
    uint256 public immutable deployTime;
    uint256 public immutable emptyRoot;

    // Shared zero hashes for Depth-8 Poseidon Merkle trees
    uint256[DEPTH] public zeros;

    struct MerkleTree {
        uint256 nextLeafIndex;
        uint256 currentRoot;
        mapping(uint256 => uint256) filledSubtrees;
    }

    // Per-epoch Incremental Merkle trees (v0.5)
    mapping(uint256 => MerkleTree) private noteTrees;
    mapping(uint256 => MerkleTree) private idTrees;

    // Root metadata: expiration timestamp & originating epoch (v0.5)
    mapping(uint256 => uint256) public rootExpiresAt;
    mapping(uint256 => uint256) public rootEpoch;
    mapping(uint256 => uint256) public idRootExpiresAt;
    mapping(uint256 => uint256) public idRootEpoch;

    mapping(uint256 => bool) public idCommitExists;

    struct SpendRecord {
        uint256 x;
        uint256 y;
        bool exists;
    }

    struct Groth16Proof {
        uint256[2] pA;
        uint256[2][2] pB;
        uint256[2] pC;
    }

    struct Hop0Data {
        uint256 root;
        uint256 nullifier;
        uint256 hopCommit;
        uint256 nonce0;
        uint256 y0;
        Groth16Proof proof;
    }

    struct Hop1Data {
        uint256 idRoot;
        address payable recipient;
        uint256 nonce1;
        uint256 y1;
        Groth16Proof proof;
    }

    struct CoverageState {
        address[] addrs;
        uint256[] remBonds;
        uint256 count;
    }

    struct WithdrawRequest {
        uint256 amount;
        uint256 unlockTime;
    }

    struct VouchReduction {
        uint256 newLimit;
        uint256 unlockTime;
        bool active;
    }

    // Core note & bond state
    mapping(address => uint256) public bonds;
    mapping(uint256 => bool) public notes;
    mapping(uint256 => SpendRecord) public firstSpend;

    // Multi-spend tracking (v0.3)
    mapping(uint256 => mapping(uint256 => bool)) public seenChallenge; // nullifier => x => used
    mapping(uint256 => address) public cheaterOf;

    // Hop-1 tracking for 2-hop chains (v0.4)
    mapping(uint256 => mapping(uint256 => SpendRecord)) public firstHop1; // nullifier => hopCommit => SpendRecord
    mapping(uint256 => mapping(uint256 => mapping(uint256 => bool))) public seenHop1Challenge; // nullifier => hopCommit => x1 => used

    // Web of Trust vouching graph (v0.3)
    mapping(address => mapping(address => uint256)) public vouchLimit; // guarantor => borrower => max ETH
    mapping(address => address[]) private guarantorsOf;
    mapping(address => mapping(address => bool)) private isGuarantor;

    // Per-epoch minted note count (v0.5)
    mapping(address => mapping(uint256 => uint256)) public mintedNotesInEpoch;

    // Anti-frontrunning timelocks (v0.5)
    mapping(address => WithdrawRequest) public withdrawRequests;
    mapping(address => mapping(address => VouchReduction)) public vouchReductions;

    event BondDeposited(address indexed account, uint256 amount, uint256 newBalance);
    event WithdrawRequested(address indexed account, uint256 amount, uint256 unlockTime);
    event WithdrawCancelled(address indexed account);
    event BondWithdrawn(address indexed account, uint256 amount);
    event VouchUpdated(address indexed guarantor, address indexed borrower, uint256 limit);
    event VouchReductionRequested(
        address indexed guarantor,
        address indexed borrower,
        uint256 newLimit,
        uint256 unlockTime
    );
    event NoteMinted(
        uint256 indexed C,
        uint256 indexed leafIndex,
        uint256 newRoot,
        uint256 indexed epoch
    );
    event IdentityRegistered(
        uint256 indexed idCommit,
        uint256 indexed leafIndex,
        uint256 newIdRoot,
        uint256 indexed epoch
    );
    event Redeemed(uint256 indexed nullifier, address indexed recipient);
    event ChainRedeemed(
        uint256 indexed nullifier,
        uint256 indexed hopCommit,
        address indexed recipient
    );
    event ChainForkDetected(uint256 indexed nullifier, uint8 forkHop, address indexed cheater);
    event CascadeSlashStep(
        uint256 indexed nullifier,
        address indexed slashedAccount,
        uint8 depth,
        uint256 amount
    );
    event DoubleSpendSlashed(
        uint256 indexed nullifier,
        address indexed cheater,
        address indexed recipient,
        uint256 paidAmount,
        uint256 shortfall
    );

    constructor(
        address _mintVerifier,
        address _spendVerifier,
        address _hopVerifier,
        address _poseidon2,
        uint256 _noteValue
    ) {
        require(_mintVerifier != address(0), "Invalid mint verifier");
        require(_spendVerifier != address(0), "Invalid spend verifier");
        require(_hopVerifier != address(0), "Invalid hop verifier");
        require(_poseidon2 != address(0), "Invalid poseidon2 address");
        require(_noteValue > 0, "Invalid note value");

        mintVerifier = IMintVerifier(_mintVerifier);
        spendVerifier = ISpendVerifier(_spendVerifier);
        hopVerifier = IHopVerifier(_hopVerifier);
        poseidon2 = IPoseidon2(_poseidon2);
        NOTE_VALUE = _noteValue;
        deployTime = block.timestamp;

        uint256 currentZero = 0;
        for (uint32 i = 0; i < DEPTH; i++) {
            zeros[i] = currentZero;
            currentZero = poseidon2.poseidon([currentZero, currentZero]);
        }
        emptyRoot = currentZero;
    }

    // -------------------------------------------------------------------------
    // Epochs & Tree View Helpers
    // -------------------------------------------------------------------------

    function currentEpoch() public view returns (uint256) {
        return (block.timestamp - deployTime) / EPOCH_DURATION;
    }

    function epochExpiresAt(uint256 epoch) public view returns (uint256) {
        return deployTime + (epoch + 1) * EPOCH_DURATION + CLAIM_WINDOW;
    }

    function getCurrentRoot() external view returns (uint256) {
        MerkleTree storage tree = noteTrees[currentEpoch()];
        return tree.nextLeafIndex == 0 ? emptyRoot : tree.currentRoot;
    }

    function getCurrentIdRoot() external view returns (uint256) {
        MerkleTree storage tree = idTrees[currentEpoch()];
        return tree.nextLeafIndex == 0 ? emptyRoot : tree.currentRoot;
    }

    function getEpochNoteCount(uint256 epoch) external view returns (uint256) {
        return noteTrees[epoch].nextLeafIndex;
    }

    function getEpochIdCount(uint256 epoch) external view returns (uint256) {
        return idTrees[epoch].nextLeafIndex;
    }

    // -------------------------------------------------------------------------
    // Bond & Withdrawal Timelock
    // -------------------------------------------------------------------------

    /// @notice Deposit ETH collateral used to cover minted notes, forwarder IDs, and slashing.
    function depositBond() external payable {
        require(msg.value > 0, "Zero bond deposit");
        bonds[msg.sender] += msg.value;
        emit BondDeposited(msg.sender, msg.value, bonds[msg.sender]);
    }

    /// @notice Request a timelocked withdrawal of bond collateral (14 days).
    ///         Immediately reduces getAvailableBond for new mints/IDs, while remaining slashable.
    function requestWithdrawBond(uint256 amount) external {
        require(amount > 0, "Zero withdraw amount");
        require(amount <= bonds[msg.sender], "Exceeds bond balance");

        uint256 unlockTime = block.timestamp + WITHDRAW_DELAY;
        withdrawRequests[msg.sender] = WithdrawRequest({
            amount: amount,
            unlockTime: unlockTime
        });

        emit WithdrawRequested(msg.sender, amount, unlockTime);
    }

    /// @notice Cancel a pending bond withdrawal request, restoring available bond immediately.
    function cancelWithdrawBond() external {
        require(withdrawRequests[msg.sender].amount > 0, "No withdraw request");
        delete withdrawRequests[msg.sender];
        emit WithdrawCancelled(msg.sender);
    }

    /// @notice Execute a matured bond withdrawal request. Pays min(requested, remaining bond).
    function executeWithdrawBond() external {
        WithdrawRequest memory req = withdrawRequests[msg.sender];
        require(req.amount > 0, "No withdraw request");
        require(block.timestamp >= req.unlockTime, "Timelock active");

        uint256 payout = req.amount <= bonds[msg.sender] ? req.amount : bonds[msg.sender];
        delete withdrawRequests[msg.sender];

        if (payout > 0) {
            bonds[msg.sender] -= payout;
            (bool ok, ) = payable(msg.sender).call{value: payout}("");
            require(ok, "ETH transfer failed");
        }

        emit BondWithdrawn(msg.sender, payout);
    }

    // -------------------------------------------------------------------------
    // Web of Trust Vouching & Reduction Timelock
    // -------------------------------------------------------------------------

    /// @notice Increase or initialize a vouching limit immediately; reductions require requestVouchReduction.
    function vouch(address borrower, uint256 limit) external {
        require(borrower != address(0), "Invalid borrower");
        require(borrower != msg.sender, "Cannot vouch for self");
        require(limit >= vouchLimit[msg.sender][borrower], "Use requestVouchReduction");

        if (!isGuarantor[borrower][msg.sender]) {
            require(guarantorsOf[borrower].length < MAX_GUARANTORS, "Too many guarantors");
            isGuarantor[borrower][msg.sender] = true;
            guarantorsOf[borrower].push(msg.sender);
        }

        vouchLimit[msg.sender][borrower] = limit;
        if (vouchReductions[msg.sender][borrower].active) {
            vouchReductions[msg.sender][borrower].active = false;
        }

        emit VouchUpdated(msg.sender, borrower, limit);
    }

    /// @notice Request a timelocked reduction of a vouching limit (14 days).
    ///         Immediately reduces getAvailableVouch for new mints/IDs, while full limit remains slashable.
    function requestVouchReduction(address borrower, uint256 newLimit) external {
        require(borrower != address(0), "Invalid borrower");
        require(newLimit < vouchLimit[msg.sender][borrower], "Not a reduction");

        uint256 unlockTime = block.timestamp + WITHDRAW_DELAY;
        vouchReductions[msg.sender][borrower] = VouchReduction({
            newLimit: newLimit,
            unlockTime: unlockTime,
            active: true
        });

        emit VouchReductionRequested(msg.sender, borrower, newLimit, unlockTime);
    }

    /// @notice Finalize a matured vouch reduction after WITHDRAW_DELAY has elapsed.
    function executeVouchReduction(address borrower) external {
        VouchReduction storage req = vouchReductions[msg.sender][borrower];
        require(req.active, "No reduction request");
        require(block.timestamp >= req.unlockTime, "Timelock active");

        uint256 updatedLimit = _min(vouchLimit[msg.sender][borrower], req.newLimit);
        vouchLimit[msg.sender][borrower] = updatedLimit;
        req.active = false;

        emit VouchUpdated(msg.sender, borrower, updatedLimit);
    }

    /// @notice List all direct guarantors registered for borrower.
    function getGuarantors(address borrower) external view returns (address[] memory) {
        return guarantorsOf[borrower];
    }

    /// @notice Bond available for new mints / ID registrations (excludes pending withdrawal).
    function getAvailableBond(address user) public view returns (uint256) {
        uint256 bal = bonds[user];
        uint256 locked = withdrawRequests[user].amount;
        return bal > locked ? bal - locked : 0;
    }

    /// @notice Vouch limit available for new mints / ID registrations (reflects pending reduction).
    function getAvailableVouch(address g, address b) public view returns (uint256) {
        uint256 current = vouchLimit[g][b];
        VouchReduction storage req = vouchReductions[g][b];
        return req.active ? _min(current, req.newLimit) : current;
    }

    /// @notice Compute effective available ETH coverage for target up to cascade depth 2,
    ///         using getAvailableBond & getAvailableVouch and protecting against cycles/diamonds.
    function getEffectiveCoverage(address target) public view returns (uint256 total) {
        uint256 maxTracked = 1 + MAX_GUARANTORS + MAX_GUARANTORS * MAX_GUARANTORS;
        CoverageState memory st = CoverageState({
            addrs: new address[](maxTracked),
            remBonds: new uint256[](maxTracked),
            count: 0
        });

        uint256 idx0 = _trackAvailableBond(st, target);
        total = st.remBonds[idx0];
        st.remBonds[idx0] = 0;

        address[] storage g1List = guarantorsOf[target];
        for (uint256 i = 0; i < g1List.length; i++) {
            address g1 = g1List[i];
            uint256 edge1Left = getAvailableVouch(g1, target);
            if (edge1Left == 0) continue;

            uint256 idx1 = _trackAvailableBond(st, g1);
            uint256 take1 = _min(edge1Left, st.remBonds[idx1]);
            if (take1 > 0) {
                st.remBonds[idx1] -= take1;
                edge1Left -= take1;
                total += take1;
            }

            if (edge1Left > 0) {
                total += _addDepth2Coverage(st, target, g1, edge1Left);
            }
        }
    }

    // -------------------------------------------------------------------------
    // Identity Registration & Note Minting (Epoch-scoped)
    // -------------------------------------------------------------------------

    /// @notice Register an anonymous forwarder identity in the current epoch's Identity Merkle tree.
    function registerIdentity(
        uint256 idCommit,
        uint256[2] calldata pA,
        uint256[2][2] calldata pB,
        uint256[2] calldata pC
    ) external {
        uint256 epoch = currentEpoch();
        require(!idCommitExists[idCommit], "Identity already registered");
        require(idTrees[epoch].nextLeafIndex < MAX_LEAVES, "Identity tree is full");
        require(getEffectiveCoverage(msg.sender) >= NOTE_VALUE, "Insufficient coverage");

        uint256[2] memory pubSignals = [uint256(uint160(msg.sender)), idCommit];
        require(mintVerifier.verifyProof(pA, pB, pC, pubSignals), "Invalid identity proof");

        idCommitExists[idCommit] = true;
        (uint256 leafIndex, uint256 newIdRoot) = _insertIntoEpochTree(idTrees[epoch], idCommit);
        idRootExpiresAt[newIdRoot] = epochExpiresAt(epoch);
        idRootEpoch[newIdRoot] = epoch;

        emit IdentityRegistered(idCommit, leafIndex, newIdRoot, epoch);
    }

    /// @notice Mint a new note commitment C into the current epoch's Note Merkle tree.
    function mintNote(
        uint256 C,
        uint256[2] calldata pA,
        uint256[2][2] calldata pB,
        uint256[2] calldata pC
    ) external payable {
        uint256 epoch = currentEpoch();
        require(msg.value == NOTE_VALUE, "Invalid note value");
        require(
            getEffectiveCoverage(msg.sender) >=
                (mintedNotesInEpoch[msg.sender][epoch] + 1) * NOTE_VALUE,
            "Insufficient coverage"
        );
        require(!notes[C], "Note already exists");

        uint256[2] memory pubSignals = [uint256(uint160(msg.sender)), C];
        require(mintVerifier.verifyProof(pA, pB, pC, pubSignals), "Invalid mint proof");

        notes[C] = true;
        mintedNotesInEpoch[msg.sender][epoch] += 1;

        (uint256 leafIndex, uint256 newRoot) = _insertIntoEpochTree(noteTrees[epoch], C);
        rootExpiresAt[newRoot] = epochExpiresAt(epoch);
        rootEpoch[newRoot] = epoch;

        emit NoteMinted(C, leafIndex, newRoot, epoch);
    }

    // -------------------------------------------------------------------------
    // Anonymous Redemption & Multi-Hop Chain Redemption
    // -------------------------------------------------------------------------

    /// @notice Anonymously redeem a direct 1-hop note using (root, nullifier) before epoch expiry.
    function redeemNote(
        uint256 root,
        uint256 nullifier,
        address payable recipient,
        uint256 nonce,
        uint256 y,
        uint256[2] calldata pA,
        uint256[2][2] calldata pB,
        uint256[2] calldata pC
    ) external {
        uint256 expires = rootExpiresAt[root];
        require(expires > 0, "Unknown Merkle root");
        require(block.timestamp <= expires, "Epoch expired");
        require(recipient != address(0), "Invalid recipient");

        uint256 x = uint256(keccak256(abi.encodePacked(recipient, nonce))) % R;
        _verifySpendProof(root, nullifier, x, y, pA, pB, pC);

        SpendRecord storage record = firstSpend[nullifier];
        if (!record.exists) {
            record.x = x;
            record.y = y;
            record.exists = true;
            seenChallenge[nullifier][x] = true;

            (bool ok, ) = recipient.call{value: NOTE_VALUE}("");
            require(ok, "ETH transfer failed");

            emit Redeemed(nullifier, recipient);
        } else {
            _handleMultiSpend(nullifier, recipient, x, y);
        }
    }

    /// @notice Anonymously redeem a 2-hop offline chain (Alice -> Bob -> Charlie) with strict epoch match.
    function redeemChain(Hop0Data calldata h0, Hop1Data calldata h1) external {
        uint256 noteExpires = rootExpiresAt[h0.root];
        require(noteExpires > 0, "Unknown Merkle root");
        require(block.timestamp <= noteExpires, "Epoch expired");

        uint256 idExpires = idRootExpiresAt[h1.idRoot];
        require(idExpires > 0, "Unknown identity root");
        require(block.timestamp <= idExpires, "Identity epoch expired");

        require(rootEpoch[h0.root] == idRootEpoch[h1.idRoot], "Epoch mismatch");
        require(h1.recipient != address(0), "Invalid recipient");

        uint256 x0 = uint256(keccak256(abi.encodePacked("HOP0", h0.hopCommit, h0.nonce0))) % R;
        uint256 x1 = uint256(keccak256(abi.encodePacked(h1.recipient, h1.nonce1))) % R;
        _verifyChainProofs(h0, h1, x0, x1);

        SpendRecord storage hop0Record = firstSpend[h0.nullifier];
        if (!hop0Record.exists) {
            hop0Record.x = x0;
            hop0Record.y = h0.y0;
            hop0Record.exists = true;
            seenChallenge[h0.nullifier][x0] = true;

            SpendRecord storage hop1Record = firstHop1[h0.nullifier][h0.hopCommit];
            hop1Record.x = x1;
            hop1Record.y = h1.y1;
            hop1Record.exists = true;
            seenHop1Challenge[h0.nullifier][h0.hopCommit][x1] = true;

            (bool ok, ) = h1.recipient.call{value: NOTE_VALUE}("");
            require(ok, "ETH transfer failed");

            emit ChainRedeemed(h0.nullifier, h0.hopCommit, h1.recipient);
        } else if (firstHop1[h0.nullifier][h0.hopCommit].exists) {
            _handleHop1Fork(h0.nullifier, h0.hopCommit, h1.recipient, x1, h1.y1);
        } else {
            _handleHop0Fork(h0.nullifier, h0.hopCommit, h1.recipient, x0, h0.y0, x1, h1.y1);
        }
    }

    // -------------------------------------------------------------------------
    // Internal Merkle, Proof, Recovery & Full-Bond Cascade Slashing
    // -------------------------------------------------------------------------

    function _insertIntoEpochTree(
        MerkleTree storage tree,
        uint256 leaf
    ) internal returns (uint256 leafIndex, uint256 newRoot) {
        leafIndex = tree.nextLeafIndex;
        require(leafIndex < MAX_LEAVES, "Merkle tree is full");

        uint256 currentIndex = leafIndex;
        uint256 currentHash = leaf;

        for (uint32 i = 0; i < DEPTH; i++) {
            if (currentIndex % 2 == 0) {
                tree.filledSubtrees[i] = currentHash;
                currentHash = poseidon2.poseidon([currentHash, zeros[i]]);
            } else {
                currentHash = poseidon2.poseidon([tree.filledSubtrees[i], currentHash]);
            }
            currentIndex /= 2;
        }

        tree.nextLeafIndex = leafIndex + 1;
        tree.currentRoot = currentHash;
        newRoot = currentHash;
    }

    function _verifySpendProof(
        uint256 root,
        uint256 nullifier,
        uint256 x,
        uint256 y,
        uint256[2] calldata pA,
        uint256[2][2] calldata pB,
        uint256[2] calldata pC
    ) internal view {
        uint256[4] memory pubSignals = [root, nullifier, x, y];
        require(spendVerifier.verifyProof(pA, pB, pC, pubSignals), "Invalid spend proof");
    }

    function _verifyChainProofs(
        Hop0Data calldata h0,
        Hop1Data calldata h1,
        uint256 x0,
        uint256 x1
    ) internal view {
        uint256[4] memory hop0Pub = [h0.root, h0.nullifier, x0, h0.y0];
        require(
            spendVerifier.verifyProof(h0.proof.pA, h0.proof.pB, h0.proof.pC, hop0Pub),
            "Invalid hop0 proof"
        );

        uint256[4] memory hop1Pub = [h1.idRoot, h0.hopCommit, x1, h1.y1];
        require(
            hopVerifier.verifyProof(h1.proof.pA, h1.proof.pB, h1.proof.pC, hop1Pub),
            "Invalid hop1 proof"
        );
    }

    function _handleMultiSpend(
        uint256 nullifier,
        address payable recipient,
        uint256 x,
        uint256 y
    ) internal {
        require(!seenChallenge[nullifier][x], "Replay detected");
        seenChallenge[nullifier][x] = true;

        SpendRecord storage record = firstSpend[nullifier];
        address cheater = _recoverCheater(record.x, record.y, x, y);

        if (cheaterOf[nullifier] == address(0)) {
            cheaterOf[nullifier] = cheater;
        }

        _slashCascade(nullifier, cheater, NOTE_VALUE, recipient);
    }

    function _handleHop1Fork(
        uint256 nullifier,
        uint256 hopCommit,
        address payable recipient,
        uint256 x1,
        uint256 y1
    ) internal {
        require(!seenHop1Challenge[nullifier][hopCommit][x1], "Replay detected");
        seenHop1Challenge[nullifier][hopCommit][x1] = true;

        SpendRecord storage prevHop1 = firstHop1[nullifier][hopCommit];
        address cheater = _recoverCheater(prevHop1.x, prevHop1.y, x1, y1);

        if (cheaterOf[nullifier] == address(0)) {
            cheaterOf[nullifier] = cheater;
        }

        emit ChainForkDetected(nullifier, 1, cheater);
        _slashCascade(nullifier, cheater, NOTE_VALUE, recipient);
    }

    function _handleHop0Fork(
        uint256 nullifier,
        uint256 hopCommit,
        address payable recipient,
        uint256 x0,
        uint256 y0,
        uint256 x1,
        uint256 y1
    ) internal {
        SpendRecord storage prevHop0 = firstSpend[nullifier];
        require(x0 != prevHop0.x && !seenChallenge[nullifier][x0], "Replay detected");
        seenChallenge[nullifier][x0] = true;

        SpendRecord storage hop1Record = firstHop1[nullifier][hopCommit];
        hop1Record.x = x1;
        hop1Record.y = y1;
        hop1Record.exists = true;
        seenHop1Challenge[nullifier][hopCommit][x1] = true;

        address cheater = _recoverCheater(prevHop0.x, prevHop0.y, x0, y0);

        if (cheaterOf[nullifier] == address(0)) {
            cheaterOf[nullifier] = cheater;
        }

        emit ChainForkDetected(nullifier, 0, cheater);
        _slashCascade(nullifier, cheater, NOTE_VALUE, recipient);
    }

    function _recoverCheater(
        uint256 x1,
        uint256 y1,
        uint256 x2,
        uint256 y2
    ) internal pure returns (address) {
        require(x2 != x1, "Identical challenges");
        uint256 dx = addmod(x2, R - x1, R);
        uint256 dy = addmod(y2, R - y1, R);
        uint256 a = mulmod(dy, modInv(dx, R), R);
        uint256 b = addmod(y1, R - mulmod(a, x1, R), R);

        require(b <= type(uint160).max, "Invalid recovered address");
        return address(uint160(b));
    }

    /// @dev Always slashes from FULL bonds[...] and FULL vouchLimit[...] regardless of active timelocks!
    function _slashCascade(
        uint256 nullifier,
        address cheater,
        uint256 needed,
        address payable recipient
    ) internal {
        uint256 rem = needed;

        // Depth 0: slash cheater's full bond first
        uint256 taken0 = _min(bonds[cheater], rem);
        if (taken0 > 0) {
            bonds[cheater] -= taken0;
            rem -= taken0;
            emit CascadeSlashStep(nullifier, cheater, 0, taken0);
        }

        // Depth 1 & Depth 2: cascade into guarantors using full vouchLimit & full bonds
        if (rem > 0) {
            address[] storage g1List = guarantorsOf[cheater];
            for (uint256 i = 0; i < g1List.length && rem > 0; i++) {
                address g1 = g1List[i];
                uint256 edge1 = vouchLimit[g1][cheater];
                if (edge1 == 0) continue;

                uint256 take1 = _min(rem, _min(edge1, bonds[g1]));
                if (take1 > 0) {
                    bonds[g1] -= take1;
                    vouchLimit[g1][cheater] -= take1;
                    rem -= take1;
                    emit CascadeSlashStep(nullifier, g1, 1, take1);
                }

                uint256 edge1Left = vouchLimit[g1][cheater];
                if (rem > 0 && edge1Left > 0) {
                    rem = _slashDepth2(nullifier, cheater, g1, rem, edge1Left);
                }
            }
        }

        uint256 paid = needed - rem;
        if (paid > 0) {
            (bool ok, ) = recipient.call{value: paid}("");
            require(ok, "ETH transfer failed");
        }

        emit DoubleSpendSlashed(nullifier, cheater, recipient, paid, rem);
    }

    function _slashDepth2(
        uint256 nullifier,
        address cheater,
        address g1,
        uint256 rem,
        uint256 edge1Left
    ) internal returns (uint256) {
        address[] storage g2List = guarantorsOf[g1];
        for (uint256 j = 0; j < g2List.length && rem > 0 && edge1Left > 0; j++) {
            address g2 = g2List[j];
            if (g2 == cheater || g2 == g1) continue;

            uint256 edge2 = vouchLimit[g2][g1];
            if (edge2 == 0) continue;

            uint256 take2 = _min(rem, _min(edge1Left, _min(edge2, bonds[g2])));
            if (take2 > 0) {
                bonds[g2] -= take2;
                vouchLimit[g2][g1] -= take2;
                vouchLimit[g1][cheater] -= take2;
                edge1Left -= take2;
                rem -= take2;
                emit CascadeSlashStep(nullifier, g2, 2, take2);
            }
        }
        return rem;
    }

    function _addDepth2Coverage(
        CoverageState memory st,
        address target,
        address g1,
        uint256 edge1Left
    ) internal view returns (uint256 added) {
        address[] storage g2List = guarantorsOf[g1];
        for (uint256 j = 0; j < g2List.length && edge1Left > 0; j++) {
            address g2 = g2List[j];
            if (g2 == target || g2 == g1) continue;

            uint256 edge2 = getAvailableVouch(g2, g1);
            if (edge2 == 0) continue;

            uint256 idx2 = _trackAvailableBond(st, g2);
            uint256 take2 = _min(edge1Left, _min(edge2, st.remBonds[idx2]));
            if (take2 > 0) {
                st.remBonds[idx2] -= take2;
                edge1Left -= take2;
                added += take2;
            }
        }
    }

    function _trackAvailableBond(
        CoverageState memory st,
        address account
    ) internal view returns (uint256 idx) {
        uint256 len = st.count;
        for (uint256 k = 0; k < len; k++) {
            if (st.addrs[k] == account) {
                return k;
            }
        }
        st.addrs[len] = account;
        st.remBonds[len] = getAvailableBond(account);
        st.count = len + 1;
        return len;
    }

    function _min(uint256 a, uint256 b) internal pure returns (uint256) {
        return a < b ? a : b;
    }

    /// @notice Modular inverse in prime field mod using Fermat's little theorem: base^(mod - 2) mod mod.
    function modInv(uint256 base, uint256 mod) public pure returns (uint256 result) {
        require(mod > 2, "Invalid modulus");
        base = base % mod;
        require(base != 0, "Zero has no modular inverse");

        uint256 exp = mod - 2;
        result = 1;
        while (exp > 0) {
            if ((exp & 1) == 1) {
                result = mulmod(result, base, mod);
            }
            base = mulmod(base, base, mod);
            exp >>= 1;
        }
    }
}
