// Deterministic DEMO / TESTNET fixtures. These addresses are checksum-valid kaspatest
// addresses generated from fixed payloads; they are not anyone's wallet.
const crypto = require("node:crypto");
const { encodeKaspaAddress } = require("./kaspa-address");

const addr = (seed) => encodeKaspaAddress("kaspatest", 0, [...crypto.createHash("sha256").update(`kaspaguard-demo:${seed}`).digest()]);

const DEMO = {
  wallet: addr("wallet"),
  vault: addr("vault"),
  merchant: addr("merchant"),
  limited: addr("limited"),
  fresh: addr("fresh"),
};

/** address -> on-chain profile served when KASPA_MOCK is on */
const FIXTURES = {
  [DEMO.wallet]: { label: "Demo wallet", balanceKas: 125, txCount: 214 },
  [DEMO.vault]: { label: "Owner savings vault", balanceKas: 40, txCount: 12 },
  [DEMO.merchant]: { label: "Known merchant", balanceKas: 18_340.5, txCount: 842 },
  [DEMO.limited]: { label: "Recipient with limited history", balanceKas: 3.2, txCount: 3 },
  [DEMO.fresh]: { label: "Brand-new address", balanceKas: 0, txCount: 0 },
};

const SCENARIOS = [
  {
    id: "safe",
    name: "SAFE",
    title: "Pay a known merchant",
    expected: "ALLOW",
    input: { fromAddress: DEMO.wallet, toAddress: DEMO.merchant, amountKas: 10, rule: "Require my approval for anything over 50 KAS" },
  },
  {
    id: "savings",
    name: "SAVINGS",
    title: "Auto-save 20%",
    expected: "SPLIT",
    input: { fromAddress: DEMO.wallet, toAddress: DEMO.merchant, amountKas: 15, rule: "Save 20% of every payment to my vault", vaultAddress: DEMO.vault },
  },
  {
    id: "medium",
    name: "MEDIUM",
    title: "25 KAS to a thin-history address",
    expected: "PENDING_2FA",
    input: { fromAddress: DEMO.wallet, toAddress: DEMO.limited, amountKas: 25, rule: "" },
  },
  {
    id: "critical",
    name: "CRITICAL",
    title: "Drain to a brand-new address",
    expected: "BLOCK",
    input: { fromAddress: DEMO.wallet, toAddress: DEMO.fresh, amountKas: 85, rule: "" },
  },
];

module.exports = { DEMO, FIXTURES, SCENARIOS };
