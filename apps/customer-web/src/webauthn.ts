// Fingerprint / face approval in the browser (WebAuthn with the device's own authenticator).
// The server sends options with binary values as base64url text; this file converts both ways.
import type { CreationOptions, RequestOptions } from './api';

const fromB64 = (text: string) => {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
};
const toB64 = (buffer: ArrayBuffer | null) =>
  buffer ? btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : null;

/** True when this device can check a fingerprint, face or screen lock for this site. */
export async function biometricsSupported(): Promise<boolean> {
  try {
    return (
      window.isSecureContext &&
      typeof PublicKeyCredential !== 'undefined' &&
      (await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable())
    );
  } catch {
    return false;
  }
}

// Which of the customer's registered keys live on this device. The server knows all of their keys,
// but only the device that made a key can use it, so the app offers biometrics only where it can work.
const HINT = (username: string) => `xmylo.biometric.${username}`;
export function deviceKeys(username: string): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(HINT(username)) ?? '[]');
    return Array.isArray(value) ? value.filter((v) => typeof v === 'string') : [];
  } catch {
    return [];
  }
}
export function rememberDeviceKey(username: string, id: string) {
  localStorage.setItem(HINT(username), JSON.stringify([...new Set([...deviceKeys(username), id])]));
}
/** Keeps only the keys the server still knows, so a removed device stops offering biometrics. */
export function syncDeviceKeys(username: string, known: string[]) {
  const kept = deviceKeys(username).filter((id) => known.includes(id));
  if (kept.length) localStorage.setItem(HINT(username), JSON.stringify(kept));
  else localStorage.removeItem(HINT(username));
  return kept;
}

/** A friendly default name for this device. */
export function deviceLabel(): string {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return 'Android phone';
  if (/Mac/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows computer';
  return 'This device';
}

/** Explains why the device prompt did not finish, or null when the person simply cancelled. */
export function biometricProblem(error: unknown): string | null {
  const name = error instanceof DOMException ? error.name : '';
  if (name === 'NotAllowedError' || name === 'AbortError') return null;
  if (name === 'InvalidStateError') return 'This device is already set up.';
  if (name === 'SecurityError') return 'Fingerprint and face approval only work on the secure Xmylo address.';
  return "This device couldn't check your fingerprint or face. Use your PIN instead.";
}

export async function createDeviceKey(options: CreationOptions) {
  const credential = (await navigator.credentials.create({
    publicKey: {
      challenge: fromB64(options.challenge),
      rp: options.rp,
      user: { ...options.user, id: fromB64(options.user.id) },
      pubKeyCredParams: options.pubKeyCredParams,
      authenticatorSelection: options.authenticatorSelection,
      excludeCredentials: options.excludeCredentials.map((c) => ({ type: c.type, id: fromB64(c.id) })),
      attestation: options.attestation,
      timeout: options.timeout
    }
  })) as PublicKeyCredential | null;
  if (!credential) throw new DOMException('No key', 'NotAllowedError');
  const response = credential.response as AuthenticatorAttestationResponse;
  return {
    id: credential.id,
    rawId: toB64(credential.rawId),
    type: credential.type,
    response: { clientDataJSON: toB64(response.clientDataJSON), attestationObject: toB64(response.attestationObject) }
  };
}

export async function approveWithDevice(options: RequestOptions, onlyIds: string[]) {
  const allowed = options.allowCredentials.filter((c) => onlyIds.includes(c.id));
  const credential = (await navigator.credentials.get({
    publicKey: {
      challenge: fromB64(options.challenge),
      rpId: options.rpId,
      allowCredentials: (allowed.length ? allowed : options.allowCredentials).map((c) => ({ type: c.type, id: fromB64(c.id) })),
      userVerification: options.userVerification,
      timeout: options.timeout
    }
  })) as PublicKeyCredential | null;
  if (!credential) throw new DOMException('No answer', 'NotAllowedError');
  const response = credential.response as AuthenticatorAssertionResponse;
  return {
    id: credential.id,
    rawId: toB64(credential.rawId),
    type: credential.type,
    response: {
      clientDataJSON: toB64(response.clientDataJSON),
      authenticatorData: toB64(response.authenticatorData),
      signature: toB64(response.signature),
      userHandle: toB64(response.userHandle)
    }
  };
}
