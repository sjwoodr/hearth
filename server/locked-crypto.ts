// The encryption behind locked chats (locked-chats.ts has the why). Each user has one random 256-bit key for all
// their locked chats. It's stored only wrapped: once under their PIN and once under their password, each stretched
// with scrypt and then mixed with a server secret (HEARTH_LOCKED_CHATS_SECRET) that never goes in the database. A copy
// of the database or a backup is then no use on its own: even knowing the PIN, the secret is still missing. With both
// the database and the secret, a short PIN can be guessed offline (4 digits in minutes, 6 in about a day of one core at
// ~75 ms a guess), so this guards against copies and accidents, not a determined admin.
//
// Everything is AES-256-GCM with a fresh 96-bit nonce, and "additional data" that ties each ciphertext to its place
// (the user, the chat, which wrap), so a row can't be moved to another chat or user and still open.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, scrypt as scryptCb, type ScryptOptions } from 'node:crypto';

/** The key itself, as the page holds it and sends it back: 32 bytes in base64url, 43 characters. */
export const KEY_TEXT = /^[A-Za-z0-9_-]{43}$/;
/** A server secret shorter than this is refused: `openssl rand -base64 32` gives 44 characters. */
export const MIN_SECRET_CHARS = 32;

// Like the password's hash (passwords.ts): ~32 MiB and roughly 50-100 ms each.
const SCRYPT: ScryptOptions = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const VERSION = 'v1';

const b64 = (bytes: Buffer) => bytes.toString('base64url');
const unb64 = (text: string) => Buffer.from(text, 'base64url');

function stretch(value: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => scryptCb(value, salt, 32, SCRYPT, (err, key) => (err ? reject(err) : resolve(key))));
}

export type WrapKind = 'pin' | 'password';

/** The key that wraps a user's key: their PIN or password, stretched, then mixed with the server secret. */
async function wrappingKey(secret: string, kind: WrapKind, userId: number, value: string, salt: Buffer): Promise<Buffer> {
  const stretched = await stretch(value, salt);
  return Buffer.from(hkdfSync('sha256', stretched, Buffer.from(secret, 'utf8'), `hearth locked chats ${VERSION} ${kind} ${userId}`, 32));
}

function encrypt(key: Buffer, plaintext: Buffer, aad: string): { nonce: Buffer; sealed: Buffer } {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const sealed = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return { nonce, sealed };
}

/** The plaintext, or undefined when the key is wrong or anything was changed (GCM checks both). */
function decrypt(key: Buffer, nonce: Buffer, sealed: Buffer, aad: string): Buffer | undefined {
  if (nonce.length !== 12 || sealed.length < 16) return undefined;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(sealed.subarray(sealed.length - 16));
    return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
  } catch {
    return undefined;
  }
}

const wrapAad = (kind: WrapKind, userId: number) => `hearth-locked-wrap:${VERSION}:${kind}:${userId}`;

/** A new random key for a user's locked chats. */
export const newChatKey = (): Buffer => randomBytes(32);

/** `key` wrapped under a PIN or password: `v1.<salt>.<nonce>.<ciphertext>`, each base64url. */
export async function wrapKey(secret: string, kind: WrapKind, userId: number, value: string, key: Buffer): Promise<string> {
  const salt = randomBytes(16);
  const { nonce, sealed } = encrypt(await wrappingKey(secret, kind, userId, value, salt), key, wrapAad(kind, userId));
  return [VERSION, b64(salt), b64(nonce), b64(sealed)].join('.');
}

/** The key inside a wrap, or undefined for the wrong PIN or password (or a wrap that isn't one). */
export async function unwrapKey(secret: string, kind: WrapKind, userId: number, value: string, wrap: string): Promise<Buffer | undefined> {
  const [version, salt, nonce, sealed, extra] = wrap.split('.');
  if (version !== VERSION || !salt || !nonce || !sealed || extra !== undefined) return undefined;
  const key = decrypt(await wrappingKey(secret, kind, userId, value, unb64(salt)), unb64(nonce), unb64(sealed), wrapAad(kind, userId));
  return key?.length === 32 ? key : undefined;
}

/** Text sealed under a key, tied to `aad` (where it lives): `v1.<nonce>.<ciphertext>`. */
export function seal(key: Buffer, text: string, aad: string): string {
  const { nonce, sealed } = encrypt(key, Buffer.from(text, 'utf8'), aad);
  return [VERSION, b64(nonce), b64(sealed)].join('.');
}

/** The text sealed in `sealed`, or undefined for the wrong key or place. */
export function open(key: Buffer, sealed: string, aad: string): string | undefined {
  const [version, nonce, body, extra] = sealed.split('.');
  if (version !== VERSION || !nonce || !body || extra !== undefined) return undefined;
  return decrypt(key, unb64(nonce), unb64(body), aad)?.toString('utf8');
}

/** The key as the page holds it. */
export const keyText = (key: Buffer) => b64(key);
/** The key the page sent, or undefined if it isn't one. */
export const keyFromText = (text: unknown): Buffer | undefined => (typeof text === 'string' && KEY_TEXT.test(text) ? unb64(text) : undefined);
