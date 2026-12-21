import crypto from 'node:crypto';

export class EventBus {
  constructor({ maxEvents = 1000 } = {}) {
    this.maxEvents = maxEvents;
    this.events = [];
    this.clients = new Set();
    this.seq = 0;
  }

  seed(existing = []) {
    if (!Array.isArray(existing)) return;
    this.events = existing.slice(-this.maxEvents);
    for (const e of this.events) {
      if (typeof e.seq === 'number' && e.seq > this.seq) this.seq = e.seq;
    }
  }

  emit(type, message, data = {}, level = 'info') {
    const event = {
      seq: ++this.seq,
      id: crypto.randomUUID(),
      ts: new Date().toISOString(),
      type,
      level,
      message,
      data,
    };
    this.events.push(event);
    if (this.events.length > this.maxEvents) {
      this.events.splice(0, this.events.length - this.maxEvents);
    }
    this.broadcast(event);
    return event;
  }

  list({ limit = 200, sessionId = null, level = null, type = null } = {}) {
    let items = this.events;
    if (sessionId) items = items.filter((e) => e.data?.sessionId === sessionId);
    if (level) items = items.filter((e) => e.level === level);
    if (type) items = items.filter((e) => e.type === type);
    return items.slice(-Math.max(1, Math.min(limit, this.maxEvents))).reverse();
  }

  addSseClient(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`retry: 2500\n\n`);
    const client = { id: crypto.randomUUID(), res };
    this.clients.add(client);

    const ping = setInterval(() => {
      try {
        res.write(`: ping ${Date.now()}\n\n`);
      } catch {
        // ignore
      }
    }, 20000);

    const cleanup = () => {
      clearInterval(ping);
      this.clients.delete(client);
      try {
        res.end();
      } catch {
        // ignore
      }
    };

    req.on('close', cleanup);
    req.on('error', cleanup);

    // Send hello event
    try {
      res.write(`event: hello\ndata: ${JSON.stringify({ ts: new Date().toISOString(), clients: this.clients.size })}\n\n`);
    } catch {
      cleanup();
    }
  }

  broadcast(event) {
    if (this.clients.size === 0) return;
    const frame = `event: activity\ndata: ${JSON.stringify(event)}\n\n`;
    for (const client of Array.from(this.clients)) {
      try {
        client.res.write(frame);
      } catch {
        this.clients.delete(client);
      }
    }
  }

  closeAll() {
    for (const client of Array.from(this.clients)) {
      try {
        client.res.end();
      } catch {
        // ignore
      }
    }
    this.clients.clear();
  }
}
