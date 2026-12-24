import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isAllowedAddress, resolveChecked } from '../../src/http/address.js';
import { BlockedAddressError } from '../../src/contracts.js';

test('public IPv4 and IPv6 addresses are allowed', () => {
  assert.equal(isAllowedAddress('93.184.216.34', 4, false), true);
  assert.equal(isAllowedAddress('8.8.8.8', 4, false), true);
  assert.equal(isAllowedAddress('2606:2800:220:1:248:1893:25c8:1946', 6, false), true);
});

test('private, link-local, CGNAT, multicast and reserved IPv4 are blocked', () => {
  for (const address of [
    '0.0.0.0', '10.1.2.3', '100.64.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255',
    '192.168.1.1', '198.18.0.1', '224.0.0.1', '240.0.0.1', '255.255.255.255',
  ]) {
    assert.equal(isAllowedAddress(address, 4, false), false, address);
  }
});

test('IPv4 loopback is blocked unless loopback is allowed for this request', () => {
  assert.equal(isAllowedAddress('127.0.0.1', 4, false), false);
  assert.equal(isAllowedAddress('127.12.0.9', 4, false), false);
  assert.equal(isAllowedAddress('127.0.0.1', 4, true), true);
});

test('IPv6 loopback, unique local, link-local, multicast and mapped addresses are blocked', () => {
  for (const address of [
    '::', '::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fec0::1', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:8.8.8.8', '64:ff9b::808:808', '2002:0a00:0001::1',
  ]) {
    assert.equal(isAllowedAddress(address, 6, false), false, address);
  }
  assert.equal(isAllowedAddress('::1', 6, true), true);
});

test('IPv6 outside 2000::/3 is blocked', () => {
  assert.equal(isAllowedAddress('4000::1', 6, false), false);
  assert.equal(isAllowedAddress('fe00::1', 6, false), false);
});

test('a host name that resolves to loopback is refused', async () => {
  await assert.rejects(resolveChecked('localhost', { allowLoopback: false }), BlockedAddressError);
});

test('an IP literal is checked without DNS', async () => {
  await assert.rejects(resolveChecked('10.0.0.5', { allowLoopback: false }), BlockedAddressError);
  const pinned = await resolveChecked('127.0.0.1', { allowLoopback: true });
  assert.deepEqual(pinned, { address: '127.0.0.1', family: 4 });
});
