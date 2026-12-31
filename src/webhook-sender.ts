import { lookup as dnsLookup } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { isIP, LookupFunction } from 'node:net';
import ipaddr from 'ipaddr.js';
import { Agent, request } from 'undici';

const TIMEOUT_MS = 10_000;

/** Merchant URLs are hostile input: only ordinary public unicast addresses are reachable. */
export function isPublicAddress(address: string): boolean {
  try {
    // process() unwraps ::ffff:10.0.0.1 so a mapped private address is seen as private.
    return ipaddr.process(address).range() === 'unicast';
  } catch {
    return false;
  }
}

const hostOf = (url: URL) => url.hostname.replace(/^\[|\]$/g, '');

export async function checkWebhookUrl(raw: string, allowPrivate: boolean): Promise<string | undefined> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'That is not a valid URL.';
  }
  if (url.username || url.password) return 'The URL must not contain a username or password.';
  if (allowPrivate) return /^https?:$/.test(url.protocol) ? undefined : 'The URL must start with https://.';
  if (url.protocol !== 'https:') return 'The URL must start with https://.';
  const host = hostOf(url);
  try {
    const found = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
    if (!found.length || !found.every((a) => isPublicAddress(a.address))) return 'The URL must point to a public server.';
  } catch {
    return 'That host name could not be found.';
  }
  return undefined;
}

/**
 * Checks the address at the moment of connecting, so DNS that changes after the
 * check above (rebinding) still can't reach a private address.
 */
const publicOnly: LookupFunction = (hostname, options, cb) => {
  dnsLookup(hostname, { ...options, all: true }, (err, found) => {
    if (err) return cb(err, '', 0);
    const bad = found.find((a) => !isPublicAddress(a.address));
    if (bad || !found[0]) return cb(new Error('host resolves to a private address'), '', 0);
    if (options.all) return (cb as unknown as (e: null, a: typeof found) => void)(null, found);
    cb(null, found[0].address, found[0].family);
  });
};

const guarded = new Agent({ connect: { lookup: publicOnly, timeout: 5_000 }, headersTimeout: TIMEOUT_MS, bodyTimeout: TIMEOUT_MS });
const open = new Agent({ headersTimeout: TIMEOUT_MS, bodyTimeout: TIMEOUT_MS });

export interface SendResult { ok: boolean; code?: number; error?: string }

export async function sendWebhook(url: string, headers: Record<string, string>, body: string, allowPrivate: boolean): Promise<SendResult> {
  try {
    const target = new URL(url);
    const host = hostOf(target);
    // An IP literal never goes through DNS, so it needs its own check.
    if (!allowPrivate && (target.protocol !== 'https:' || (isIP(host) && !isPublicAddress(host)))) {
      return { ok: false, error: 'URL is not allowed' };
    }
    // undici does not follow redirects, so a redirect can't lead anywhere private.
    const res = await request(target, {
      method: 'POST', headers, body, dispatcher: allowPrivate ? open : guarded, signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    res.body.on('error', () => undefined).destroy();
    const ok = res.statusCode >= 200 && res.statusCode < 300;
    return { ok, code: res.statusCode, error: ok ? undefined : `HTTP ${res.statusCode}` };
  } catch (err) {
    return { ok: false, error: ((err as Error).message || 'request failed').slice(0, 300) };
  }
}
