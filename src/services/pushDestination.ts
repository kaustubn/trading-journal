import { lookup, LookupAddress } from 'node:dns';
import https from 'node:https';
import { BlockList, isIP, LookupFunction } from 'node:net';
import webpush from 'web-push';

interface Destination {
  identity: string;
  familyPattern: string;
  tokenPattern: string;
  endpoint: string;
}

const providers = {
  google: '^https://fcm\\.googleapis\\.com[.:/]',
  mozilla: '^https://updates\\.push\\.services\\.mozilla\\.com[.:/]',
  apple: '^https://web\\.push\\.apple\\.com[.:/]',
  windows: '^https://[a-z0-9-]+\\.notify\\.windows\\.com[.:/]',
};

// The relaxed form is used ONLY to reserve an existing capability, never for delivery.
// Alternate FCM /wp and /fcm/send forms, and WNS shards, can name the same device.
export function pushDestination(raw: unknown, legacyIdentityOnly = false): Destination | null {
  if (typeof raw !== 'string' || !raw || raw.length > 1000) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  let path: string;
  try { path = decodeURIComponent(url.pathname).replace(/\/+/g, '/'); } catch { return null; }
  const tokenPattern = '[A-Za-z0-9_:-]+';
  let provider: keyof typeof providers, token: string, canonicalPath: string;
  if (/^[a-z0-9-]+\.notify\.windows\.com$/.test(host)) {
    const fields = url.searchParams.getAll('token');
    if (!/^\/(?:w\/)?$/.test(path) || fields.length !== 1 || !/^[A-Za-z0-9+/=_-]+$/.test(fields[0])) return null;
    provider = 'windows'; token = fields[0]; canonicalPath = path + '?token=' + encodeURIComponent(token);
    // Browsers may serialize percent escapes using lowercase hex. WNS tokens stay opaque.
    if (!legacyIdentityOnly && raw.replace(/%[a-f0-9]{2}/gi, m => m.toUpperCase()) !== 'https://' + host + canonicalPath) return null;
  } else {
    let format: RegExp;
    if (host === 'fcm.googleapis.com') { provider = 'google'; format = new RegExp('^(/(?:wp|fcm/send)/)(' + tokenPattern + ')/?$'); }
    else if (host === 'updates.push.services.mozilla.com') { provider = 'mozilla'; format = new RegExp('^(/wpush/v[12]/)(' + tokenPattern + ')/?$'); }
    else if (host === 'web.push.apple.com') { provider = 'apple'; format = new RegExp('^(/)(' + tokenPattern + ')/?$'); }
    else return null;
    const match = path.match(format);
    if (!match) return null;
    token = match[2]; canonicalPath = match[1] + token;
    if (!legacyIdentityOnly && raw !== 'https://' + host + canonicalPath) return null;
  }
  // The token suffix is case-sensitive. Allow legacy percent-encoded ASCII in the
  // SQL candidate filter. Full identities are compared in application code under lock.
  const suffix = [...token.slice(-20)].map(char => {
    const literal = /[a-zA-Z0-9_/-]/.test(char) ? char : '\\' + char;
    const hex = char.charCodeAt(0).toString(16).replace(/[a-f]/g, c => '[' + c + c.toUpperCase() + ']');
    return '(' + literal + '|%' + hex + ')';
  }).join('');
  return { identity: provider + ':' + token, familyPattern: providers[provider],
    tokenPattern: suffix, endpoint: 'https://' + host + canonicalPath };
}

// Only globally routable unicast answers qualify. Mapped IPv4, translation,
// documentation, benchmarking, local, multicast and transition prefixes fail closed.
const special = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0',8], ['10.0.0.0',8], ['100.64.0.0',10], ['127.0.0.0',8], ['169.254.0.0',16],
  ['172.16.0.0',12], ['192.0.0.0',24], ['192.0.2.0',24], ['192.31.196.0',24], ['192.52.193.0',24],
  ['192.88.99.0',24], ['192.168.0.0',16], ['192.175.48.0',24], ['198.18.0.0',15],
  ['198.51.100.0',24], ['203.0.113.0',24], ['224.0.0.0',4], ['240.0.0.0',4],
] as const) special.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['2001::',23], ['2001:db8::',32], ['2002::',16], ['2620:4f:8000::',48], ['3fff::',20],
] as const) special.addSubnet(address, prefix, 'ipv6');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

export function publicAnswers(answers: LookupAddress[]): boolean {
  return answers.length > 0 && answers.every(({ address, family }) => {
    if (isIP(address) !== family || address.includes('%')) return false;
    return family === 4 ? !special.check(address, 'ipv4') :
      family === 6 && globalV6.check(address, 'ipv6') && !special.check(address, 'ipv6');
  });
}

/** The socket consumes the exact answers vetted by this lookup. No second resolver or proxy. */
export function guardedLookup(expectedHost: string, resolve = lookup): LookupFunction {
  return (host, options, complete) => {
    const denied = () => complete(new Error('Push address unavailable'), '', 0);
    if (host !== expectedHost) return denied();
    resolve(host, { all: true, verbatim: true }, (error, addresses) => {
      if (error || !publicAnswers(addresses)) return denied();
      const eligible = addresses.filter(a => !options.family || options.family === a.family);
      if (!eligible.length) return denied();
      if (options.all) complete(null, eligible);
      else complete(null, eligible[0].address, eligible[0].family);
    });
  };
}

export class PushDeliveryUnconfirmed extends Error {
  constructor() { super('Notification delivery could not be confirmed'); }
}

/** web-push produces the encrypted payload and signed headers. This transport makes a
 * single TLS request, does not redirect or read response text, and bounds total time. */
export async function sendToDevice(subscription: webpush.PushSubscription, payload: string, onThrottle?: (seconds: number) => void): Promise<number> {
  const dest = pushDestination(subscription.endpoint);
  if (!dest) throw new Error('Push destination unavailable');
  const url = new URL(dest.endpoint);
  const signed = webpush.generateRequestDetails(subscription, payload, { TTL: 3600, urgency: 'high' });
  return new Promise<number>((resolve, reject) => {
    let transmitted = false;
    const request = https.request(url, {
      method: signed.method, headers: signed.headers, agent: false, rejectUnauthorized: true,
      servername: url.hostname, lookup: guardedLookup(url.hostname), signal: AbortSignal.timeout(8000),
    }, response => {
      const status = response.statusCode;
      if (status === 429 && onThrottle) {
        const header = response.headers['retry-after'];
        const value = typeof header === 'string' ? header.trim() : '';
        const seconds = value === '' ? 60 : /^\d+$/.test(value) ? Number(value) : Math.ceil((Date.parse(value) - Date.now()) / 1000);
        onThrottle(Number.isFinite(seconds) ? Math.max(1,seconds) : 0);
      }
      response.destroy();
      if (typeof status === 'number') resolve(status);
      else reject(new PushDeliveryUnconfirmed());
    });
    request.once('socket', socket => socket.once('secureConnect', () => { transmitted = true; }));
    request.once('finish', () => { transmitted = true; });
    request.once('error', () => reject(transmitted ? new PushDeliveryUnconfirmed() : new Error('Push request failed')));
    request.end(signed.body);
  });
}
