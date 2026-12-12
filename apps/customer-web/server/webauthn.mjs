// WebAuthn (fingerprint, face or device screen lock) checks, standard library only.
// Registration accepts any attestation format but does not trust it: the bank only needs to know that
// this browser holds a key that the device unlocks with the customer's biometric or screen lock.
// Every check below follows the WebAuthn Level 2 verification steps that matter for that.
import { createHash, createPublicKey, timingSafeEqual, verify } from 'node:crypto';

export class WebAuthnError extends Error {}

const sha256 = (data) => createHash('sha256').update(data).digest();
const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;
const FLAG_ATTESTED_DATA = 0x40;

/** Accepted key algorithms (COSE ids): ES256, EdDSA, RS256. */
export const ALGORITHMS = [-7, -8, -257];

// ---------------------------------------------------------------- CBOR (the subset WebAuthn uses)

/** Decodes one CBOR item at `offset`. Returns the value and the offset after it. */
export function decodeCbor(bytes, offset = 0, depth = 0) {
  if (depth > 16) throw new WebAuthnError('CBOR nested too deeply');
  const need = (n) => {
    if (offset + n > bytes.length) throw new WebAuthnError('CBOR ended early');
  };
  need(1);
  const first = bytes[offset++];
  const major = first >> 5;
  const info = first & 0x1f;
  let length;
  if (info < 24) length = info;
  else if (info === 24) (need(1), (length = bytes[offset]), (offset += 1));
  else if (info === 25) (need(2), (length = bytes.readUInt16BE(offset)), (offset += 2));
  else if (info === 26) (need(4), (length = bytes.readUInt32BE(offset)), (offset += 4));
  else if (info === 27) {
    need(8);
    const big = bytes.readBigUInt64BE(offset);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new WebAuthnError('CBOR number too large');
    length = Number(big);
    offset += 8;
  } else throw new WebAuthnError('CBOR indefinite lengths are not supported');

  switch (major) {
    case 0:
      return { value: length, offset };
    case 1:
      return { value: -1 - length, offset };
    case 2:
      need(length);
      return { value: bytes.subarray(offset, offset + length), offset: offset + length };
    case 3:
      need(length);
      return { value: bytes.subarray(offset, offset + length).toString('utf8'), offset: offset + length };
    case 4: {
      const list = [];
      for (let i = 0; i < length; i++) {
        const item = decodeCbor(bytes, offset, depth + 1);
        list.push(item.value);
        offset = item.offset;
      }
      return { value: list, offset };
    }
    case 5: {
      const map = new Map();
      for (let i = 0; i < length; i++) {
        const key = decodeCbor(bytes, offset, depth + 1);
        const value = decodeCbor(bytes, key.offset, depth + 1);
        map.set(key.value, value.value);
        offset = value.offset;
      }
      return { value: map, offset };
    }
    case 7:
      if (info === 20) return { value: false, offset };
      if (info === 21) return { value: true, offset };
      if (info === 22) return { value: null, offset };
      throw new WebAuthnError('CBOR value type not supported');
    default:
      throw new WebAuthnError('CBOR tags are not supported');
  }
}

// ---------------------------------------------------------------- keys

/** Turns a COSE public key into a Node key object, with its algorithm. */
export function coseToKey(cose) {
  if (!(cose instanceof Map)) throw new WebAuthnError('Public key is not a COSE key');
  const kty = cose.get(1);
  const alg = cose.get(3);
  const b = (label) => {
    const v = cose.get(label);
    if (!Buffer.isBuffer(v) && !(v instanceof Uint8Array)) throw new WebAuthnError('COSE key is missing a part');
    return Buffer.from(v).toString('base64url');
  };
  let jwk;
  if (kty === 2 && alg === -7 && cose.get(-1) === 1) jwk = { kty: 'EC', crv: 'P-256', x: b(-2), y: b(-3) };
  else if (kty === 1 && alg === -8 && cose.get(-1) === 6) jwk = { kty: 'OKP', crv: 'Ed25519', x: b(-2) };
  else if (kty === 3 && alg === -257) jwk = { kty: 'RSA', n: b(-1), e: b(-2) };
  else throw new WebAuthnError('This device offered a key type the bank does not accept');
  return { key: createPublicKey({ key: jwk, format: 'jwk' }), alg };
}

function verifySignature(alg, publicKey, data, signature) {
  const key = createPublicKey({ key: publicKey, format: 'der', type: 'spki' });
  if (alg === -7) return verify('sha256', data, { key, dsaEncoding: 'der' }, signature);
  if (alg === -257) return verify('sha256', data, key, signature);
  if (alg === -8) return verify(null, data, key, signature);
  return false;
}

// ---------------------------------------------------------------- shared checks

function bytesOf(value, what) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+={0,2}$/.test(value) || value.length > 16_384) {
    throw new WebAuthnError(`${what} is missing or not base64url`);
  }
  return Buffer.from(value, 'base64url');
}

function sameBytes(a, b) {
  return a.length === b.length && timingSafeEqual(a, b);
}

function checkClientData(raw, { type, challenge, origins }) {
  let data;
  try {
    data = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new WebAuthnError('Client data is not JSON');
  }
  if (data.type !== type) throw new WebAuthnError(`Client data type is ${data.type}, not ${type}`);
  if (typeof data.challenge !== 'string' || !sameBytes(Buffer.from(data.challenge, 'base64url'), Buffer.from(challenge, 'base64url'))) {
    throw new WebAuthnError('Challenge does not match');
  }
  if (!origins.includes(data.origin)) throw new WebAuthnError(`Origin ${data.origin} is not allowed`);
  if (data.crossOrigin === true) throw new WebAuthnError('Cross-origin use is not allowed');
  return data;
}

function parseAuthData(authData, rpId) {
  if (authData.length < 37) throw new WebAuthnError('Authenticator data is too short');
  if (!sameBytes(authData.subarray(0, 32), sha256(rpId))) throw new WebAuthnError('Key belongs to another site');
  const flags = authData[32];
  if (!(flags & FLAG_USER_PRESENT)) throw new WebAuthnError('The device did not confirm the person was present');
  if (!(flags & FLAG_USER_VERIFIED)) throw new WebAuthnError('The device did not check a fingerprint, face or screen lock');
  return { flags, signCount: authData.readUInt32BE(33) };
}

// ---------------------------------------------------------------- registration

/**
 * Checks a navigator.credentials.create() answer.
 * @returns {{ id: string, publicKey: Buffer, alg: number, signCount: number }}
 */
export function verifyRegistration(credential, { challenge, origins, rpId }) {
  const id = typeof credential?.id === 'string' ? credential.id : '';
  const rawId = bytesOf(credential?.rawId ?? id, 'Credential id');
  if (!id || b64urlOf(rawId) !== id.replace(/=+$/, '') || rawId.length > 1023) throw new WebAuthnError('Credential id is not valid');
  if (credential.type !== 'public-key') throw new WebAuthnError('Not a public key credential');
  const clientData = bytesOf(credential.response?.clientDataJSON, 'Client data');
  checkClientData(clientData, { type: 'webauthn.create', challenge, origins });
  const attestation = decodeCbor(bytesOf(credential.response?.attestationObject, 'Attestation')).value;
  if (!(attestation instanceof Map)) throw new WebAuthnError('Attestation is not a CBOR map');
  const authData = Buffer.from(attestation.get('authData') ?? []);
  const { flags, signCount } = parseAuthData(authData, rpId);
  if (!(flags & FLAG_ATTESTED_DATA)) throw new WebAuthnError('No key in the attestation');
  if (authData.length < 55) throw new WebAuthnError('Attested credential data is too short');
  const idLength = authData.readUInt16BE(53);
  const credentialId = authData.subarray(55, 55 + idLength);
  if (!sameBytes(credentialId, rawId)) throw new WebAuthnError('Credential id does not match the attestation');
  const cose = decodeCbor(authData, 55 + idLength).value;
  const { key, alg } = coseToKey(cose);
  return { id: b64urlOf(rawId), publicKey: key.export({ format: 'der', type: 'spki' }), alg, signCount };
}

// ---------------------------------------------------------------- sign-off (assertion)

/**
 * Checks a navigator.credentials.get() answer against the stored key.
 * @returns {{ signCount: number }}
 */
export function verifyAssertion(credential, { challenge, origins, rpId, publicKey, alg, signCount: storedCount }) {
  const clientData = bytesOf(credential?.response?.clientDataJSON, 'Client data');
  const authData = bytesOf(credential?.response?.authenticatorData, 'Authenticator data');
  const signature = bytesOf(credential?.response?.signature, 'Signature');
  checkClientData(clientData, { type: 'webauthn.get', challenge, origins });
  const { signCount } = parseAuthData(authData, rpId);
  if (!verifySignature(alg, publicKey, Buffer.concat([authData, sha256(clientData)]), signature)) {
    throw new WebAuthnError('Signature is not valid');
  }
  // A counter that goes backwards suggests a copied key. Many phones always report 0, which is allowed.
  if ((signCount !== 0 || storedCount !== 0) && signCount <= storedCount) throw new WebAuthnError('Signature counter went backwards');
  return { signCount };
}

export function b64urlOf(bytes) {
  return Buffer.from(bytes).toString('base64url');
}
