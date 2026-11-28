const { parseKaspaAddress } = require("./kaspa-address");

const AMOUNT_RE = /^\d{1,12}(\.\d{1,8})?$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/**
 * Validates POST /api/analyze input. Nothing reaches the Kaspa API or the AI model unless this passes.
 * @returns {{ ok: true, value: object } | { ok: false, errors: string[] }}
 */
function validateAnalyzeInput(body, limits) {
  const errors = [];
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, errors: ["body must be a JSON object"] };

  const str = (v) => (typeof v === "string" ? v.trim() : v == null ? "" : null);

  const fromAddress = str(body.fromAddress);
  const toAddress = str(body.toAddress);
  const vaultAddress = str(body.vaultAddress);
  const rawRule = str(body.rule);

  const from = typeof fromAddress === "string" && fromAddress ? parseKaspaAddress(fromAddress) : null;
  const to = typeof toAddress === "string" && toAddress ? parseKaspaAddress(toAddress) : null;
  if (!fromAddress) errors.push("fromAddress is required");
  else if (!from.valid) errors.push(`fromAddress is not a valid Kaspa address (${from.error})`);
  if (!toAddress) errors.push("toAddress is required");
  else if (!to.valid) errors.push(`toAddress is not a valid Kaspa address (${to.error})`);

  let vault = null;
  if (vaultAddress === null) errors.push("vaultAddress must be a string");
  else if (vaultAddress) {
    vault = parseKaspaAddress(vaultAddress);
    if (!vault.valid) errors.push(`vaultAddress is not a valid Kaspa address (${vault.error})`);
  }

  if (from?.valid && to?.valid && from.network !== to.network) errors.push("fromAddress and toAddress are on different networks");
  if (from?.valid && vault?.valid && from.network !== vault.network) errors.push("vaultAddress is on a different network");
  if (from?.valid && to?.valid && fromAddress === toAddress) errors.push("fromAddress and toAddress must differ");

  // Amount: finite, positive, <= 8 decimals (sompi precision), bounded.
  let amountKas = NaN;
  const a = body.amountKas;
  if (typeof a === "number") amountKas = a;
  else if (typeof a === "string" && AMOUNT_RE.test(a.trim())) amountKas = Number(a.trim());
  if (!Number.isFinite(amountKas)) errors.push("amountKas must be a finite number");
  else if (amountKas <= 0) errors.push("amountKas must be positive");
  else if (amountKas > limits.maxAmountKas) errors.push(`amountKas exceeds the maximum of ${limits.maxAmountKas} KAS`);
  else if (Math.round(amountKas * 1e8) / 1e8 !== amountKas) errors.push("amountKas supports at most 8 decimals");

  if (rawRule === null) errors.push("rule must be a string");
  const rule = (rawRule || "").replace(CONTROL, " ").replace(/\s+/g, " ");
  if (rule.length > limits.maxRuleLength) errors.push(`rule must be at most ${limits.maxRuleLength} characters`);

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    value: { fromAddress, toAddress, amountKas, rule, vaultAddress: vaultAddress || "", network: from.network },
  };
}

const TX_ID_RE = /^tx_\d{5}$/;
const isTxId = (v) => typeof v === "string" && TX_ID_RE.test(v);

module.exports = { validateAnalyzeInput, isTxId, TX_ID_RE };
