import type { Request } from 'express';
import { createHmac } from 'node:crypto';
import { BlockList, isIPv6 } from 'node:net';
import { z } from 'zod';
import { config } from '../config.js';
import { pool } from '../db.js';
import { logger } from '../logger.js';

// Everyone behind Docker or the same office router has the same private address, so it proves nothing.
const localOnly = new BlockList();
for (const [net, bits] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['127.0.0.0', 8], ['169.254.0.0', 16]] as const) {
  localOnly.addSubnet(net, bits, 'ipv4');
}
localOnly.addSubnet('fc00::', 7, 'ipv6');
localOnly.addSubnet('fe80::', 10, 'ipv6');
localOnly.addAddress('::1', 'ipv6');

const publicAddress = (ip = '') => {
  const address = ip.replace(/^::ffff:/i, '');
  return address && !localOnly.check(address, isIPv6(address) ? 'ipv6' : 'ipv4') ? address : null;
};

const hash = (value: string) => createHmac('sha256', config.JWT_SECRET).update(value).digest('hex').slice(0, 32);

/** Remembers the browser and the network of a logged-in user. A failure here must never block a login. */
export async function rememberDevice(userId: string, req: Request): Promise<void> {
  const device = z.uuid().safeParse(req.get('x-device-id'));
  const address = publicAddress(req.ip);
  const seen = [
    ...(device.success ? [['device', hash(device.data.toLowerCase())]] : []),
    ...(address ? [['network', hash(address)]] : []),
  ];
  try {
    for (const [kind, value] of seen) await saveDevice(userId, kind!, value!);
  } catch (err) {
    logger.warn({ err }, 'could not remember the device');
  }
}

export const saveDevice = (userId: string, kind: string, value: string) =>
  pool.query(
    `INSERT INTO user_devices (user_id, kind, hash) VALUES ($1, $2, $3)
     ON CONFLICT (user_id, kind, hash) DO UPDATE SET last_seen = now()`,
    [userId, kind, value],
  );
