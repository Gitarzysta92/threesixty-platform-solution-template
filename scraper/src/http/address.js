// Address check for outgoing requests. Internal to src/http; other folders use index.js.

import { BlockList, isIP } from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockedAddressError, CollectorError } from '../contracts.js';

// Addresses that are never reachable from the collector. Two lists: a BlockList matches IPv4 addresses against IPv6 rules too (the mapped range
// ::ffff:0:0/96 would then match every IPv4 address), so each family gets its own list.
const NEVER4 = new BlockList();
// IPv4: unspecified, private, CGNAT, loopback, link-local, benchmark, reserved,
// multicast (240/4 includes the broadcast address).
for (const net of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.168.0.0/16', '198.18.0.0/15', '224.0.0.0/4', '240.0.0.0/4',
]) NEVER4.addSubnet(net.split('/')[0], Number(net.split('/')[1]), 'ipv4');
const NEVER6 = new BlockList();
// IPv6: unspecified, loopback, IPv4-mapped, IPv4-compatible, NAT64, discard, 6to4,
// unique local, link-local, site-local, multicast.
for (const net of [
  '::/128', '::1/128', '::/96', '::ffff:0:0/96', '64:ff9b::/96', '100::/64', '2002::/16',
  'fc00::/7', 'fe80::/10', 'fec0::/10', 'ff00::/8',
]) NEVER6.addSubnet(net.split('/')[0], Number(net.split('/')[1]), 'ipv6');

const LOOPBACK_V4 = new BlockList();
LOOPBACK_V4.addSubnet('127.0.0.0', 8, 'ipv4');
const LOOPBACK_V6 = new BlockList();
LOOPBACK_V6.addSubnet('::1', 128, 'ipv6');

/**
 * True when `address` may be contacted. Only global unicast addresses (IPv4 outside the
 * ranges above, IPv6 in 2000::/3) pass. Loopback passes only when `allowLoopback` is set.
 * @param {string} address
 * @param {number} family 4 or 6
 * @param {boolean} allowLoopback
 */
export function isAllowedAddress(address, family, allowLoopback) {
  const loopback = family === 4 ? LOOPBACK_V4.check(address, 'ipv4') : LOOPBACK_V6.check(address, 'ipv6');
  if (loopback) return allowLoopback;
  if (family === 4) return !NEVER4.check(address, 'ipv4');
  if (NEVER6.check(address, 'ipv6')) return false;
  // Only 2000::/3 is global unicast: the first 3 bits of the first group are 001.
  const first = Number.parseInt(address.split(':')[0] || '0', 16);
  return (first >>> 13) === 1;
}

/**
 * Resolves `hostname` and checks every address it gives. Returns the first address,
 * which the caller must connect to (no second lookup, so DNS rebinding cannot help).
 * @param {string} hostname  without brackets
 * @param {{allowLoopback: boolean}} options
 * @returns {Promise<{address: string, family: number}>}
 */
export async function resolveChecked(hostname, { allowLoopback }) {
  /** @type {{address: string, family: number}[]} */
  let found;
  if (isIP(hostname)) {
    found = [{ address: hostname, family: isIP(hostname) }];
  } else {
    try {
      found = await dnsLookup(hostname, { all: true, verbatim: true });
    } catch (cause) {
      throw new CollectorError('network', `cannot resolve ${hostname}`, { cause });
    }
  }
  if (found.length === 0) throw new BlockedAddressError(`no address for ${hostname}`);
  for (const { address, family } of found) {
    if (!isAllowedAddress(address, family, allowLoopback)) {
      throw new BlockedAddressError(`${hostname} resolves to a private, loopback or otherwise blocked address`);
    }
  }
  return found[0];
}
