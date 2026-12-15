import crypto from 'crypto';

// Encrypts broker credentials at rest with AES-256-GCM.
// Key derives from the ENCRYPTION_KEY env var (any length → sha256 → 32 bytes).
const RAW = process.env.ENCRYPTION_KEY || '';
const KEY = RAW ? crypto.createHash('sha256').update(RAW).digest() : null;
const previousRaw = process.env.ENCRYPTION_KEY_PREVIOUS;
const previousKey = previousRaw ? crypto.createHash('sha256').update(previousRaw).digest() : null;
const legacyPrefix = 'enc:v1:';
const currentPrefix = 'enc:v2:';

export function encrypt(plain: string | null | undefined): string | null | undefined {
  if (plain == null || plain === '') return plain;
  if (!KEY) throw new Error('Encryption key unavailable');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const prefix = process.env.ENCRYPTION_WRITE_V2 === '1' ? currentPrefix : legacyPrefix;
  return prefix + Buffer.concat([iv, tag, enc]).toString('base64');
}

export function decrypt(value: string | null | undefined, detectLegacyPlaintext?: (candidate: string) => boolean, activeKeyOnly = false): string | null | undefined {
  if (value == null || value === '') return value;
  if (!KEY) throw new Error('Encryption key unavailable');
  if (!value.startsWith('enc:')) {
    if (!/^\s*enc[:\s]/i.test(value) && detectLegacyPlaintext?.(value)) return value;
    throw new Error('Unrecognized credential format');
  }
  const legacy = value.startsWith(legacyPrefix);
  if (!legacy && !value.startsWith(currentPrefix)) throw new Error('Unknown encryption version');
  const encoded = value.slice((legacy ? legacyPrefix : currentPrefix).length);
  const raw = Buffer.from(encoded, 'base64');
  if (raw.toString('base64') !== encoded) throw new Error('Invalid encrypted value');
  if (raw.length < 28) throw new Error('Invalid encrypted value');
  for (const key of (legacy && !activeKeyOnly ? [KEY, previousKey] : [KEY])) {
    if (!key) continue;
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
    } catch {
      // Only authenticated plaintext may be returned.
    }
  }
  throw new Error('Encrypted value could not be authenticated');
}
