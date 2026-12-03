/**
 * Runner TLS: the app-owned CA and the leaf certificates it signs (rule 40).
 *
 * Architecture (D13): the app holds the CA private key and signs leaves; the runner only ever receives
 * `leaf.crt + leaf.key`. The URL is an IP HTTPS endpoint, so a leaf carries an **IP SAN** and a changed IP means
 * re-sign one and paste it into the runner again. Trust is enforced by `packages/react-native-runner-http`
 * pinning the CA public key, which is why nothing here touches Android's trust store and why no
 * `network_security_config` exists.
 *
 * WHY HAND-ROLLED DER INSTEAD OF A WEBCRYPTO LIBRARY: Hermes has no `crypto.subtle`, so `@peculiar/x509` (which
 * signs with `CryptoKey` objects) cannot run on device without also shipping a full WebCrypto polyfill. The EC
 * math and SHA-256 come from `@noble/curves` / `@noble/hashes` (pure JS, Hermes-safe) and the ASN.1 wrapping is
 * written out below - two dependency surfaces instead of three, and no platform crypto assumptions.
 *
 * ENTROPY IS A HARD REQUIREMENT: a P-256 private key generated from `Math.random` is guessable, which would make
 * the CA forgeable - strictly worse than no CA at all. `randomBytes()` therefore refuses rather than degrade; its
 * primary source is `java.security.SecureRandom` via `packages/react-native-runner-http` (Hermes has no
 * `crypto.getRandomValues`).
 *
 * Everything is en-US (rule 14). Field-level mistakes here surface as "invalid certificate" at TLS time, so the
 * acceptance recipe lives in `docs/runner-protocol.md` (openssl verify + x509 -text).
 */
import { p256 } from "@noble/curves/p256"
import { sha256 } from "@noble/hashes/sha256"
import { secureRandomBytes } from "react-native-runner-http"

/** CA lifetime (10 years) and leaf lifetime (1 year, D13). */
export const CA_VALID_DAYS = 3650
export const LEAF_VALID_DAYS = 365
export const LEAF_VALID_DAYS_MAX = 825

/** Thrown when no OS-backed random source exists - never silently falls back to a weak source. */
export class NoEntropyError extends Error {
  constructor() {
    super(
      "This build has no secure random source, so certificate keys cannot be generated. " +
        "Key generation needs react-native-runner-http (SecureRandom) - rebuild the app if it is missing. " +
        "Nothing was created."
    )
    this.name = "NoEntropyError"
  }
}

/**
 * CSPRNG only. Two sources, in priority order:
 *   1. `packages/react-native-runner-http` (`java.security.SecureRandom`) - the OS-backed source, available in any
 *      APK that contains that module;
 *   2. `crypto.getRandomValues` - present in some debugging setups and on future RN releases, absent on device.
 * When neither exists this THROWS. It must never degrade to `Math.random`: a guessable P-256 scalar makes the CA
 * forgeable, which is strictly worse than having no CA.
 */
export function randomBytes(length: number): Uint8Array {
  const native = secureRandomBytes(length)
  if (native) return native

  const cryptoObj = (globalThis as { crypto?: { getRandomValues?: (arr: Uint8Array) => Uint8Array } }).crypto
  if (cryptoObj?.getRandomValues) {
    const out = new Uint8Array(length)
    cryptoObj.getRandomValues(out)
    return out
  }

  throw new NoEntropyError()
}

// ---------------------------------------------------------------------------------------------
// ASN.1 DER primitives
// ---------------------------------------------------------------------------------------------

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0)
  const out = new Uint8Array(total)
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

function derLength(n: number): Uint8Array {
  if (n < 0x80) return new Uint8Array([n])
  const bytes: number[] = []
  let rest = n
  while (rest > 0) {
    bytes.unshift(rest & 0xff)
    rest >>= 8
  }
  return new Uint8Array([0x80 | bytes.length, ...bytes])
}

/** One TL V element */
function tlv(tag: number, content: Uint8Array): Uint8Array {
  return concat(new Uint8Array([tag]), derLength(content.length), content)
}

/**
 * Hand-written UTF-8 (strings <-> bytes). Hermes ships **no** `TextEncoder`/`TextDecoder`, and the repo bans
 * polyfills, so certificate names and SANs must not go through them. These two helpers cover everything a CN or a
 * hostname can contain (ASCII plus any BMP/astral codepoint via surrogate pairs).
 */
export function utf8Encode(text: string): Uint8Array {
  const out: number[] = []
  for (const char of text) {
    let cp = char.codePointAt(0) ?? 0
    if (cp < 0x80) out.push(cp)
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f))
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f))
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f))
  }
  return new Uint8Array(out)
}

export function utf8Decode(bytes: Uint8Array): string {
  let out = ""
  for (let i = 0; i < bytes.length; ) {
    const b0 = bytes[i++]
    let cp: number
    if (b0 < 0x80) cp = b0
    else if ((b0 & 0xe0) === 0xc0) cp = ((b0 & 0x1f) << 6) | (bytes[i++] & 0x3f)
    else if ((b0 & 0xf0) === 0xe0) cp = ((b0 & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f)
    else cp = ((b0 & 0x07) << 18) | ((bytes[i++] & 0x3f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f)
    out += String.fromCodePoint(cp)
  }
  return out
}

const seq = (...items: Uint8Array[]) => tlv(0x30, concat(...items))
const set = (...items: Uint8Array[]) => tlv(0x31, concat(...items))
const explicit0 = (content: Uint8Array) => tlv(0xa0, content)
const explicit3 = (content: Uint8Array) => tlv(0xa3, content)
const octetString = (content: Uint8Array) => tlv(0x04, content)
const utf8String = (text: string) => tlv(0x0c, utf8Encode(text))
const bitString = (content: Uint8Array) => tlv(0x03, concat(new Uint8Array([0]), content))
const boolTrue = () => new Uint8Array([0x01, 0x01, 0xff])

/** Minimal two's-complement positive INTEGER (leading zero kept when the top bit would read as negative). */
function integer(value: bigint): Uint8Array {
  if (value === BigInt(0)) return tlv(0x02, new Uint8Array([0]))
  const bytes: number[] = []
  let rest = value
  while (rest > BigInt(0)) {
    bytes.unshift(Number(rest & BigInt(0xff)))
    rest >>= BigInt(8)
  }
  if (bytes[0] & 0x80) bytes.unshift(0)
  return tlv(0x02, new Uint8Array(bytes))
}

function integerFromBytes(bytes: Uint8Array): Uint8Array {
  const trimmed = trimLeadingZeros(bytes)
  const needPad = trimmed.length > 0 && (trimmed[0] & 0x80) !== 0
  return tlv(0x02, concat(needPad ? new Uint8Array([0]) : new Uint8Array(0), trimmed))
}

function trimLeadingZeros(bytes: Uint8Array): Uint8Array {
  let i = 0
  while (i < bytes.length - 1 && bytes[i] === 0) i++
  return bytes.subarray(i)
}

/** Dotted OID -> DER; handles the first two arcs' 40*x+y packing and base-128 continuation bytes. */
function oid(dotted: string): Uint8Array {
  const arcs = dotted.split(".").map((part) => Number(part))
  const body: number[] = [arcs[0] * 40 + arcs[1]]
  for (const arc of arcs.slice(2)) {
    const stack: number[] = [arc & 0x7f]
    let rest = Math.floor(arc / 128)
    while (rest > 0) {
      stack.unshift((rest & 0x7f) | 0x80)
      rest = Math.floor(rest / 128)
    }
    body.push(...stack)
  }
  return tlv(0x06, new Uint8Array(body))
}

const OID_CN = "2.5.4.3"
const OID_BASIC_CONSTRAINTS = "2.5.29.19"
const OID_KEY_USAGE = "2.5.29.15"
const OID_SUBJECT_ALT_NAME = "2.5.29.17"
const OID_EXT_KEY_USAGE = "2.5.29.37"
const OID_SERVER_AUTH = "1.3.6.1.5.5.7.3.1"
const OID_EC_PUBLIC_KEY = "1.2.840.10045.2.1"
const OID_PRIME256V1 = "1.2.840.10045.3.1.7"
const OID_ECDSA_WITH_SHA256 = "1.2.840.10045.4.3.2"

/** ecdsa-with-SHA256 takes no parameters */
const SIG_ALG = seq(oid(OID_ECDSA_WITH_SHA256))
const EC_ALG = seq(oid(OID_EC_PUBLIC_KEY), oid(OID_PRIME256V1))

/** UTCTime (YYMMDDHHMMSSZ) - every validity window here stays inside 1950..2049. */
function utcTime(date: Date): Uint8Array {
  const iso = date.toISOString() // 2026-11-27T10:20:30.000Z
  const stamp = `${iso.slice(2, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`
  return tlv(0x17, utf8Encode(stamp))
}

function nameOf(commonName: string): Uint8Array {
  return seq(set(seq(oid(OID_CN), utf8String(commonName))))
}

function spkiOf(publicKey: Uint8Array): Uint8Array {
  return seq(EC_ALG, bitString(publicKey))
}

function extension(extOid: string, critical: boolean, value: Uint8Array): Uint8Array {
  return critical ? seq(oid(extOid), boolTrue(), octetString(value)) : seq(oid(extOid), octetString(value))
}

/** keyUsage BIT STRING content: bit index -> MSB-first byte, with the count of unused trailing bits. */
function keyUsage(bits: number[]): Uint8Array {
  const maxBit = Math.max(...bits)
  const byteLen = Math.floor(maxBit / 8) + 1
  const out = new Uint8Array(byteLen)
  for (const bit of bits) out[Math.floor(bit / 8)] |= 0x80 >> bit % 8
  const unused = byteLen * 8 - (maxBit + 1)
  return tlv(0x03, concat(new Uint8Array([unused]), out))
}

function ipv4San(ip: string): Uint8Array | null {
  const parts = ip.trim().split(".")
  if (parts.length !== 4) return null
  const bytes = parts.map((p) => Number(p))
  if (bytes.some((b) => !Number.isInteger(b) || b < 0 || b > 255)) return null
  return tlv(0x87, new Uint8Array(bytes)) // [7] iPAddress
}

function dnsSan(host: string): Uint8Array {
  return tlv(0x82, utf8Encode(host.trim())) // [2] dNSName
}

/** `10.0.0.5` -> iPAddress entry, anything else -> dNSName. Never both. */
export function sanEntry(san: string): Uint8Array {
  return ipv4San(san) ?? dnsSan(san)
}

export function isIpv4(san: string): boolean {
  return ipv4San(san) !== null
}

// ---------------------------------------------------------------------------------------------
// Keys, certificates, PEM
// ---------------------------------------------------------------------------------------------

export interface KeyPair {
  /** 32-byte P-256 scalar */
  privateKey: Uint8Array
  /** 65-byte uncompressed point (0x04 || X || Y) */
  publicKey: Uint8Array
}

export function generateKeyPair(): KeyPair {
  for (let attempt = 0; attempt < 8; attempt++) {
    const privateKey = randomBytes(32)
    // Reject the (astronomically rare) out-of-range scalars rather than emitting an unusable key.
    try {
      const publicKey = p256.getPublicKey(privateKey, false)
      if (publicKey.length === 65) return { privateKey, publicKey }
    } catch {
      // retry
    }
  }
  throw new Error("Could not generate a valid P-256 key pair")
}

/**
 * Raw 64-byte r||s view of a noble signature. noble-curves returns an `ECDSASignature` object (older releases)
 * or raw bytes (newer ones), so both shapes are accepted rather than pinning one release's API.
 */
function rawSignature(sig: unknown): Uint8Array {
  if (sig instanceof Uint8Array) return sig
  const shaped = sig as { toCompactRawBytes?: () => Uint8Array }
  if (typeof shaped?.toCompactRawBytes === "function") return shaped.toCompactRawBytes()
  throw new Error("Unexpected ECDSA signature shape")
}

/** ECDSA-SHA256 signature in DER (r,s) form, as certificates require. */
function signDer(tbs: Uint8Array, privateKey: Uint8Array): Uint8Array {
  const compact = rawSignature(p256.sign(sha256(tbs), privateKey))
  return seq(integerFromBytes(compact.subarray(0, 32)), integerFromBytes(compact.subarray(32, 64)))
}

export interface CertificateSpec {
  subject: string
  issuer: string
  notBefore: Date
  notAfter: Date
  isCa: boolean
  /** leaf only: the IP or hostname the runner is reached at */
  san?: string
}

function extensionsOf(spec: CertificateSpec): Uint8Array[] {
  if (spec.isCa) {
    return [
      // basicConstraints: cA TRUE, pathLenConstraint 0 (this CA signs leaves only)
      extension(OID_BASIC_CONSTRAINTS, true, seq(boolTrue(), integer(BigInt(0)))),
      // keyUsage: keyCertSign(5) + cRLSign(6) - no digitalSignature for a CA
      extension(OID_KEY_USAGE, true, keyUsage([5, 6])),
    ]
  }
  const exts = [
    extension(OID_BASIC_CONSTRAINTS, true, seq()),
    // keyUsage: digitalSignature(0) - TLS server keys sign the handshake, not other certificates
    extension(OID_KEY_USAGE, true, keyUsage([0])),
    extension(OID_EXT_KEY_USAGE, false, seq(oid(OID_SERVER_AUTH))),
  ]
  if (spec.san) exts.push(extension(OID_SUBJECT_ALT_NAME, false, seq(sanEntry(spec.san))))
  return exts
}

function buildCertificate(spec: CertificateSpec, subjectKey: Uint8Array, signingKey: Uint8Array): Uint8Array {
  const serial = integerFromBytes(randomBytes(16))
  const tbs = seq(
    explicit0(integer(BigInt(2))), // v3
    serial,
    SIG_ALG,
    nameOf(spec.issuer),
    seq(utcTime(spec.notBefore), utcTime(spec.notAfter)),
    nameOf(spec.subject),
    spkiOf(subjectKey),
    explicit3(seq(...extensionsOf(spec)))
  )
  return seq(tbs, SIG_ALG, bitString(signDer(tbs, signingKey)))
}

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

export function bytesToBase64(bytes: Uint8Array): string {
  let out = ""
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]
    const b1 = bytes[i + 1]
    const b2 = bytes[i + 2]
    out += B64_ALPHABET[b0 >> 2]
    out += B64_ALPHABET[((b0 & 0x03) << 4) | ((b1 ?? 0) >> 4)]
    out += i + 1 < bytes.length ? B64_ALPHABET[((b1 & 0x0f) << 2) | ((b2 ?? 0) >> 6)] : "="
    out += i + 2 < bytes.length ? B64_ALPHABET[b2 & 0x3f] : "="
  }
  return out
}

export function base64ToBytes(input: string): Uint8Array {
  const clean = input.replace(/[\s\r\n]+/g, "").replace(/=+$/, "")
  const out: number[] = []
  let buffer = 0
  let bits = 0
  for (const char of clean) {
    const value = B64_ALPHABET.indexOf(char)
    if (value < 0) continue
    buffer = (buffer << 6) | value
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out.push((buffer >> bits) & 0xff)
    }
  }
  return new Uint8Array(out)
}

/** PEM wrapping at 64 columns (what openssl / Node expect). */
function pem(label: string, der: Uint8Array): string {
  const body = bytesToBase64(der).replace(/(.{64})/g, "$1\n")
  return `-----BEGIN ${label}-----\n${body.trimEnd()}\n-----END ${label}-----`
}

/** PKCS#8 PrivateKeyInfo wrapping an RFC 5915 ECPrivateKey - the format Node/openssl read as "PRIVATE KEY". */
function pkcs8(privateKey: Uint8Array, publicKey: Uint8Array): string {
  const ecPrivateKey = seq(
    integer(BigInt(1)),
    octetString(privateKey),
    explicit0(oid(OID_PRIME256V1)),
    tlv(0xa1, bitString(publicKey))
  )
  const privateKeyInfo = seq(integer(BigInt(0)), EC_ALG, octetString(ecPrivateKey))
  return pem("PRIVATE KEY", privateKeyInfo)
}

export interface GeneratedCertificate {
  certPem: string
  keyPem: string
  /** Base64 P-256 scalar for EncryptedStorage (the PEM is the export form, this is the stored form) */
  privateKeyB64: string
  publicKeyB64: string
  notBefore: string
  notAfter: string
}

/**
 * Rebuild the PKCS#8 PEM from a stored base64 scalar (the CA export path). The public key is re-derived, so a
 * stored CA key always exports as a complete, openssl-readable private key.
 */
export function privateKeyPemFromB64(privateKeyB64: string): string {
  const privateKey = base64ToBytes(privateKeyB64)
  if (privateKey.length !== 32) throw new Error("The stored CA key is unusable; generate the CA again")
  return pkcs8(privateKey, p256.getPublicKey(privateKey, false))
}

function addDays(from: Date, days: number): Date {
  return new Date(from.getTime() + days * 24 * 60 * 60 * 1000)
}

/** Self-signed CA: issuer == subject, cA TRUE, keyCertSign|cRLSign. */
export function createCa(commonName: string, days = CA_VALID_DAYS): GeneratedCertificate {
  const keyPair = generateKeyPair()
  const notBefore = new Date()
  const notAfter = addDays(notBefore, days)
  const subject = commonName.trim() || "CafebeeAI Runner CA"
  const der = buildCertificate(
    { subject, issuer: subject, notBefore, notAfter, isCa: true },
    keyPair.publicKey,
    keyPair.privateKey
  )
  return {
    certPem: pem("CERTIFICATE", der),
    keyPem: pkcs8(keyPair.privateKey, keyPair.publicKey),
    privateKeyB64: bytesToBase64(keyPair.privateKey),
    publicKeyB64: bytesToBase64(keyPair.publicKey),
    notBefore: notBefore.toISOString(),
    notAfter: notAfter.toISOString(),
  }
}

/** Leaf signed by the app CA: cA FALSE, digitalSignature, serverAuth, one IP-or-DNS SAN. */
export function createLeaf(
  ca: { commonName: string; privateKeyB64: string },
  opts: { commonName: string; san: string; days?: number }
): GeneratedCertificate {
  const keyPair = generateKeyPair()
  const signingKey = base64ToBytes(ca.privateKeyB64)
  if (signingKey.length !== 32) throw new Error("The stored CA key is unusable; generate the CA again")
  const notBefore = new Date()
  const notAfter = addDays(notBefore, Math.min(opts.days ?? LEAF_VALID_DAYS, LEAF_VALID_DAYS_MAX))
  const der = buildCertificate(
    {
      subject: opts.commonName.trim() || "Runner leaf",
      issuer: ca.commonName,
      notBefore,
      notAfter,
      isCa: false,
      san: opts.san.trim(),
    },
    keyPair.publicKey,
    signingKey
  )
  return {
    certPem: pem("CERTIFICATE", der),
    keyPem: pkcs8(keyPair.privateKey, keyPair.publicKey),
    privateKeyB64: bytesToBase64(keyPair.privateKey),
    publicKeyB64: bytesToBase64(keyPair.publicKey),
    notBefore: notBefore.toISOString(),
    notAfter: notAfter.toISOString(),
  }
}

/** Certificate validity without parsing ASN.1 (we stored it at issue time). */
export function isExpired(notAfterIso: string): boolean {
  const at = Date.parse(notAfterIso)
  return Number.isFinite(at) ? at <= Date.now() : false
}

export function formatDate(iso: string): string {
  const at = Date.parse(iso)
  if (!Number.isFinite(at)) return "-"
  return new Date(at).toISOString().slice(0, 10)
}

// ---------------------------------------------------------------------------------------------
// Parsing back from PEM (the `v1/tls_ca` import path)
// ---------------------------------------------------------------------------------------------

/** Strip PEM armor + base64-decode the body. Throws when the label does not match. */
export function pemToBytes(pemText: string, label: string): Uint8Array {
  const match = new RegExp(`-----BEGIN ${label}-----([\\s\\S]*?)-----END ${label}-----`).exec(pemText)
  if (!match) throw new Error(`Expected a "${label}" PEM block`)
  const bytes = base64ToBytes(match[1])
  if (bytes.length === 0) throw new Error(`The "${label}" PEM block is empty`)
  return bytes
}

interface Tlv {
  tag: number
  value: Uint8Array
}

/** Read one TLV at `offset`; returns the element and the offset just past it. */
function readTlv(bytes: Uint8Array, offset: number): { tlv: Tlv; next: number } {
  if (offset + 2 > bytes.length) throw new Error("Truncated DER")
  const tag = bytes[offset]
  let at = offset + 1
  let length = bytes[at++]
  if (length & 0x80) {
    const count = length & 0x7f
    if (count === 0 || count > 4) throw new Error("Unsupported DER length")
    length = 0
    for (let i = 0; i < count; i++) length = (length << 8) | bytes[at++]
  }
  if (at + length > bytes.length) throw new Error("Truncated DER value")
  return { tlv: { tag, value: bytes.subarray(at, at + length) }, next: at + length }
}

function readChildren(bytes: Uint8Array): Tlv[] {
  const out: Tlv[] = []
  let at = 0
  while (at < bytes.length) {
    const { tlv, next } = readTlv(bytes, at)
    out.push(tlv)
    at = next
  }
  return out
}

/**
 * Extract the 32-byte P-256 scalar from a PKCS#8 (`BEGIN PRIVATE KEY`) PEM. Deliberately narrow: it walks
 * PrivateKeyInfo -> ECPrivateKey and keeps the OCTET STRING that follows the version INTEGER, which is the only
 * shape `privateKeyPemFromB64` ever emits. Anything else is rejected instead of guessed at.
 */
export function privateKeyB64FromPem(pemText: string): string {
  const der = pemToBytes(pemText, "PRIVATE KEY")
  const outer = readChildren(der)
  const privateKeyInfo = outer[0]
  if (!privateKeyInfo || privateKeyInfo.tag !== 0x30) throw new Error("Not a PKCS#8 private key")

  const parts = readChildren(privateKeyInfo.value)
  const wrapped = parts.find((part) => part.tag === 0x04)
  if (!wrapped) throw new Error("PKCS#8 key carries no ECPrivateKey")

  // RFC 5915: the OCTET STRING wraps a SEQUENCE { INTEGER 1, OCTET STRING privateKey, [0] params, [1] publicKey }.
  // That inner SEQUENCE has to be unwrapped first - reading `wrapped.value` directly yields the SEQUENCE itself,
  // whose tag is 0x30, and the version check below would reject every well-formed key.
  const inner = readChildren(wrapped.value)
  const ecPrivateKey = inner[0]
  if (!ecPrivateKey || ecPrivateKey.tag !== 0x30) throw new Error("PKCS#8 key does not wrap an ECPrivateKey SEQUENCE")

  const ec = readChildren(ecPrivateKey.value)
  const version = ec[0]
  const scalar = ec[1]
  if (!version || version.tag !== 0x02) throw new Error("ECPrivateKey has no version")
  if (!scalar || scalar.tag !== 0x04 || scalar.value.length !== 32) {
    throw new Error("ECPrivateKey does not carry a 32-byte P-256 scalar")
  }
  return bytesToBase64(scalar.value)
}

/** The CA certificate's own CN, read from the DER rather than trusted from the JSON (import validation). */
export function commonNameFromCertPem(certPem: string): string | null {
  try {
    const der = pemToBytes(certPem, "CERTIFICATE")
    // OID 2.5.4.3 encoded (55 04 03) followed by its string. Two string tags matter: UTF8String (0x0c) is what
    // this app's own `nameOf` writes, but openssl and most external tools encode CN as PrintableString (0x13) -
    // rejecting that made a perfectly valid foreign CA fall back to the document's common_name (or fail when
    // absent). PrintableString is an ASCII subset, so utf8Decode reads it unchanged.
    const needle = [0x06, 0x03, 0x55, 0x04, 0x03]
    for (let i = 0; i + needle.length + 2 <= der.length; i++) {
      if (!needle.every((byte, k) => der[i + k] === byte)) continue
      const { tlv } = readTlv(der, i + needle.length)
      if (tlv.tag !== 0x0c && tlv.tag !== 0x13) continue
      const text = utf8Decode(tlv.value).trim()
      if (text) return text
    }
    return null
  } catch {
    return null
  }
}