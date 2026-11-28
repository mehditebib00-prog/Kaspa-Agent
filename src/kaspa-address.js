// Kaspa address validation (CashAddr-style bech32: prefix + 8-char polymod checksum).
// Used to reject malformed input before any external API call.
const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const PREFIXES = { kaspa: "mainnet", kaspatest: "testnet", kaspasim: "simnet", kaspadev: "devnet" };
// version byte -> payload length (bytes): 0 = Schnorr pubkey, 1 = ECDSA pubkey, 8 = script hash
const VERSION_LEN = { 0: 32, 1: 33, 8: 32 };

function polymod(values) {
  let c = 1n;
  for (const d of values) {
    const c0 = c >> 35n;
    c = ((c & 0x07ffffffffn) << 5n) ^ BigInt(d);
    if (c0 & 0x01n) c ^= 0x98f2bc8e61n;
    if (c0 & 0x02n) c ^= 0x79b76d99e2n;
    if (c0 & 0x04n) c ^= 0xf33e5fb3c4n;
    if (c0 & 0x08n) c ^= 0xae2eabe2a8n;
    if (c0 & 0x10n) c ^= 0x1e4f43e470n;
  }
  return c ^ 1n;
}

const prefixValues = (prefix) => [...prefix].map((ch) => ch.charCodeAt(0) & 0x1f).concat(0);

function convertBits(data, from, to, pad) {
  let acc = 0;
  let bits = 0;
  const out = [];
  const maxv = (1 << to) - 1;
  for (const v of data) {
    acc = (acc << from) | v;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & maxv);
    }
  }
  if (pad && bits > 0) out.push((acc << (to - bits)) & maxv);
  else if (!pad && (bits >= from || ((acc << (to - bits)) & maxv))) return null;
  return out;
}

/** @returns {{ valid: true, prefix: string, network: string, version: number } | { valid: false, error: string }} */
function parseKaspaAddress(input) {
  if (typeof input !== "string") return { valid: false, error: "address must be a string" };
  const addr = input.trim();
  if (addr.length > 100) return { valid: false, error: "address too long" };
  if (addr !== addr.toLowerCase()) return { valid: false, error: "address must be lowercase" };
  const sep = addr.indexOf(":");
  if (sep < 1) return { valid: false, error: "missing network prefix" };
  const prefix = addr.slice(0, sep);
  if (!PREFIXES[prefix]) return { valid: false, error: `unknown prefix "${prefix}"` };
  const data = [];
  for (const ch of addr.slice(sep + 1)) {
    const v = CHARSET.indexOf(ch);
    if (v < 0) return { valid: false, error: `invalid character "${ch}"` };
    data.push(v);
  }
  if (data.length < 9) return { valid: false, error: "address too short" };
  if (polymod(prefixValues(prefix).concat(data)) !== 0n) return { valid: false, error: "checksum mismatch" };
  const bytes = convertBits(data.slice(0, -8), 5, 8, false);
  if (!bytes || !bytes.length) return { valid: false, error: "invalid payload" };
  const version = bytes[0];
  if (VERSION_LEN[version] === undefined || bytes.length - 1 !== VERSION_LEN[version]) return { valid: false, error: "unsupported address version" };
  return { valid: true, prefix, network: PREFIXES[prefix], version };
}

/** Encode a payload into an address (used for deterministic demo fixtures). */
function encodeKaspaAddress(prefix, version, payloadBytes) {
  const data = convertBits([version, ...payloadBytes], 8, 5, true);
  const mod = polymod(prefixValues(prefix).concat(data, [0, 0, 0, 0, 0, 0, 0, 0]));
  const checksum = [];
  for (let i = 0; i < 8; i++) checksum.push(Number((mod >> BigInt(5 * (7 - i))) & 0x1fn));
  return `${prefix}:${data.concat(checksum).map((v) => CHARSET[v]).join("")}`;
}

module.exports = { parseKaspaAddress, encodeKaspaAddress };
