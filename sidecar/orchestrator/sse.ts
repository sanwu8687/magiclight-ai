import type { FastifyReply } from "fastify";

export interface SseEvent {
  type: string;
  payload: unknown;
  ts: string;
}

class SseHub {
  private clients = new Set<FastifyReply>();
  private listeners = new Set<(type: string, payload: unknown) => void>();
  private heartbeatTimer: NodeJS.Timeout | null = null;

  onBroadcast(fn: (type: string, payload: unknown) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  addClient(reply: FastifyReply): void {
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": "*",
    });
    reply.raw.write(`event: connected\ndata: ${JSON.stringify({ ok: true, ts: new Date().toISOString() })}\n\n`);
    this.clients.add(reply);
    this.ensureHeartbeat();

    reply.raw.on("close", () => {
      this.clients.delete(reply);
      if (this.clients.size === 0 && this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
    });
  }

  broadcast(type: string, payload: unknown): void {
    const evt: SseEvent = {
      type,
      payload,
      ts: new Date().toISOString(),
    };
    for (const fn of this.listeners) {
      try {
        fn(type, payload);
      } catch {
        // ignore cache-hook listener error
      }
    }
    const chunk = `event: ${type}\ndata: ${JSON.stringify(evt)}\n\n`;
    for (const client of this.clients) {
      try {
        client.raw.write(chunk);
      } catch {
        this.clients.delete(client);
      }
    }
  }

  private ensureHeartbeat(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      const msg = `: heartbeat ${Date.now()}\n\n`;
      for (const client of this.clients) {
        try {
          client.raw.write(msg);
        } catch {
          this.clients.delete(client);
        }
      }
    }, 15_000);
    this.heartbeatTimer.unref();
  }

  closeAll(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const client of this.clients) {
      try {
        client.raw.end();
      } catch {
        // ignore
      }
    }
    this.clients.clear();
  }
}

export const sseHub = new SseHub();
