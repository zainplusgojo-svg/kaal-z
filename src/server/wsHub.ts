import type { IncomingMessage } from 'node:http';
import type { Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { verifySessionToken } from './crypto.ts';

interface ClientSocket {
  ws: WebSocket;
  userId: string;
}

class WsHub {
  private wss: WebSocketServer | null = null;
  private clients = new Set<ClientSocket>();

  attach(server: Server): void {
    if (this.wss) return;
    this.wss = new WebSocketServer({ noServer: true });

    server.on('upgrade', (request: IncomingMessage, socket, head) => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      if (url.pathname !== '/ws') {
        return;
      }

      const tokenParam = url.searchParams.get('token') ?? '';
      const payload = verifySessionToken(tokenParam);
      if (!payload) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      this.wss!.handleUpgrade(request, socket, head, (ws) => {
        const client: ClientSocket = { ws, userId: payload.uid };
        this.clients.add(client);

        ws.send(
          JSON.stringify({
            type: 'ws:connected',
            payload: { userId: payload.uid, timestamp: new Date().toISOString() },
          }),
        );

        ws.on('close', () => {
          this.clients.delete(client);
        });

        ws.on('error', () => {
          this.clients.delete(client);
        });
      });
    });
  }

  emitToUser(userId: string, eventType: string, payload: unknown): void {
    const data = JSON.stringify({ type: eventType, payload });
    for (const client of this.clients) {
      if (client.userId === userId && client.ws.readyState === WebSocket.OPEN) {
        client.ws.send(data);
      }
    }
  }
}

export const wsHub = new WsHub();
