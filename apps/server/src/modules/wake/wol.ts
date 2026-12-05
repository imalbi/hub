import { createSocket } from 'node:dgram';

export const WOL_PORT = 9;
export const MAC_PATTERN = /^([0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}$/;
export const WAKE_TARGET_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

export type WakeTarget = { mac: string; broadcast: string };
export type WakeTargets = Readonly<Record<string, WakeTarget>>;
export type SendUdp = (packet: Uint8Array, port: number, address: string) => Promise<void>;

/** Build a 102-byte Wake-on-LAN magic packet (6x 0xFF followed by 16 repetitions of the 6-byte MAC). */
export function buildMagicPacket(mac: string): Buffer {
  if (!MAC_PATTERN.test(mac)) {
    throw new Error(`Invalid MAC address: ${mac}`);
  }
  const octets = mac.split(/[:-]/).map((part) => Number.parseInt(part, 16));
  const packet = Buffer.alloc(6 + 16 * 6, 0xff);
  for (let i = 0; i < 16; i += 1) {
    for (let j = 0; j < 6; j += 1) {
      packet[6 + i * 6 + j] = octets[j] ?? 0;
    }
  }
  return packet;
}

/** Send a UDP broadcast datagram and always close the socket on completion or failure. */
export function sendUdpPacket(packet: Uint8Array, port: number, address: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = createSocket('udp4');
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      try {
        socket.close();
      } catch {
        /* Ignore close errors after completion. */
      }
      if (error) reject(error);
      else resolve();
    };
    socket.once('error', finish);
    socket.bind(0, () => {
      if (settled) return;
      try {
        socket.setBroadcast(true);
        socket.send(packet, port, address, (error) => {
          finish(error ?? undefined);
        });
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
  });
}
