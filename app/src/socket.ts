import { useSyncExternalStore } from 'react';
import { io, type Socket } from 'socket.io-client';
import { startSync, stopSync } from './clock';

let socket: Socket | null = null;
let status = { connected: false, instance: '' };
const listeners = new Set<() => void>();

function setStatus(next: typeof status): void {
  status = next;
  listeners.forEach((listener) => listener());
}

export function connectSocket(token: string): void {
  disconnectSocket();
  const s = io({ transports: ['websocket'], auth: { token } });
  socket = s;
  s.on('hello', ({ instance }: { instance: string }) => setStatus({ connected: true, instance }));
  s.on('connect', () => startSync(() => s.timeout(3000).emitWithAck('time:sync')));
  s.on('disconnect', () => {
    setStatus({ connected: false, instance: '' });
    // The time we already worked out stays valid, so the countdown keeps running.
    stopSync();
  });
}

export function disconnectSocket(): void {
  socket?.disconnect();
  socket = null;
}

export const getSocket = () => socket;

export function useConnection() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => status,
  );
}
