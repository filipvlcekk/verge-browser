import { request as httpRequest, STATUS_CODES, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Duplex } from 'node:stream';
import { VergeClient } from '../../node/src/client.js';
import type { ConnectionConfig } from './config.js';
import { redact } from './redact.js';

export const SESSION_PREFIX = '/verge-browser/session';
/** The Xpra client opens its WebSocket on the page path, which the Web host matches exactly. */
export const SESSION_SOCKET = `${SESSION_PREFIX}/`;

/** Request headers the session page and its WebSocket need; DSH credentials and cookies stay on this side. */
const FORWARD_HEADERS = [
  'accept', 'accept-encoding', 'accept-language', 'cache-control', 'content-length', 'content-type',
  'if-modified-since', 'if-none-match', 'range', 'user-agent',
  'sec-websocket-extensions', 'sec-websocket-key', 'sec-websocket-protocol', 'sec-websocket-version',
];
/** The session runs on the DSH origin, so only DSH may frame it. */
const FRAME_POLICY = "frame-ancestors 'self'";
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

interface Session {
  cookie: string;
  ticket: string;
  path: string;
}

/** The DSH Host's request check (`ctx.connection`): Host/Origin fence plus the signed DSH browser login. */
export interface HostConnection {
  requestRejection(request: Pick<IncomingMessage, 'headers'>): 401 | 403 | undefined;
}

/**
 * Proxy the live Verge session through the DSH host.
 * The browser then talks only to this origin: the Verge session cookie and the
 * admin token never reach it, and no third-party cookie is involved.
 * Only requests the DSH host admits (signed-in, same-origin) reach Verge.
 */
export class SessionProxy {
  private session?: Session;
  private pending?: Promise<Session>;

  constructor(private readonly config: ConnectionConfig, private readonly connection: HostConnection) {}

  /** Concurrent requests share one ticket exchange. */
  private open(): Promise<Session> {
    if (this.session) return Promise.resolve(this.session);
    return this.pending ??= this.create().finally(() => { this.pending = undefined; });
  }

  private async create(): Promise<Session> {
    const api = new VergeClient({
      baseUrl: this.config.baseUrl,
      token: this.config.token,
      fetchImpl: (input, init) => fetch(input, {
        ...init, redirect: 'manual', signal: AbortSignal.timeout(this.config.requestTimeoutMs),
      }),
    });
    const ticket = await api.createSessionTicket(this.config.sandbox, { mode: 'reusable', ttl_sec: this.config.handoffTtlSec });
    const response = await fetch(ticket.session_url, {
      redirect: 'manual', signal: AbortSignal.timeout(this.config.requestTimeoutMs),
    });
    const cookie = (response.headers as Headers & { getSetCookie?(): string[] }).getSetCookie?.()
      ?.map(value => value.split(';')[0]).filter(value => value.includes('=')).join('; ');
    await response.body?.cancel();
    if (!cookie) throw new Error(`Verge issued no session cookie (HTTP ${response.status})`);
    this.session = {
      cookie,
      ticket: ticket.ticket,
      path: new URL(ticket.session_url).pathname.replace(/\/$/, ''),
    };
    return this.session;
  }

  /** Drop a rejected session unless a concurrent request already replaced it. */
  private expire(stale: Session): void { if (this.session === stale) this.session = undefined; }

  private send(path: string, method: string, headers: IncomingMessage['headers'], cookie: string, upgrade = false) {
    const base = new URL(this.config.baseUrl);
    const outgoing: OutgoingHttpHeaders = {};
    for (const name of FORWARD_HEADERS) if (headers[name] !== undefined) outgoing[name] = headers[name];
    if (upgrade) {
      outgoing.connection = 'Upgrade';
      outgoing.upgrade = headers.upgrade ?? 'websocket';
    }
    return (base.protocol === 'https:' ? httpsRequest : httpRequest)({
      protocol: base.protocol,
      hostname: base.hostname,
      port: base.port || undefined,
      method,
      path,
      headers: { ...outgoing, host: base.host, cookie },
    });
  }

  /** Copy one upstream response to the browser without its Verge cookie, keeping Verge's policy and adding the frame limit. */
  private relay(response: IncomingMessage, res: ServerResponse): void {
    const headers: OutgoingHttpHeaders = { ...response.headers };
    delete headers['set-cookie'];
    const policy = response.headers['content-security-policy'];
    // A comma separates policies; the browser enforces each of them.
    headers['content-security-policy'] = policy ? `${policy}, ${FRAME_POLICY}` : FRAME_POLICY;
    res.writeHead(response.statusCode ?? 502, headers);
    response.pipe(res);
  }

  private fail(res: ServerResponse, error: unknown): void {
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`Verge session is unavailable.\n${redact(error instanceof Error ? error.message : String(error), this.config.token)}\n`);
  }

  /** Resolve one upstream response for a bodyless request. */
  private async read(session: Session, path: string, headers: IncomingMessage['headers']): Promise<IncomingMessage> {
    return new Promise((resolve, reject) => {
      const upstream = this.send(path, 'GET', headers, session.cookie);
      upstream.on('response', resolve);
      upstream.on('error', reject);
      upstream.end();
    });
  }

  /**
   * Fetch the Xpra entry page. Verge answers with a session cookie and a redirect that drops
   * the ticket, so follow that hop here: the browser must never see a Verge URL.
   */
  private async entry(session: Session, headers: IncomingMessage['headers'], res: ServerResponse, refresh: boolean): Promise<void> {
    const base = new URL(this.config.baseUrl);
    let path = `${session.path}/?ticket=${encodeURIComponent(session.ticket)}`;
    let response = await this.read(session, path, headers);
    for (let hop = 0; hop < 3; hop++) {
      const location = response.headers.location;
      if (!REDIRECTS.has(response.statusCode ?? 0) || !location) break;
      const next = new URL(location, base);
      response.resume();
      if (next.origin !== base.origin || !next.pathname.startsWith(session.path)) break;
      path = `${next.pathname}${next.search}`;
      response = await this.read(session, path, headers);
    }
    if (response.statusCode === 401 && refresh) {
      response.resume();
      this.expire(session);
      return this.entry(await this.open(), headers, res, false);
    }
    this.relay(response, res);
  }

  /** Serve one proxied request; a rejected cookie is replaced once before giving up. */
  async http(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rejection = this.connection.requestRejection(req);
    if (rejection) {
      res.writeHead(rejection, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(`${STATUS_CODES[rejection]}\n`);
      return;
    }
    const suffix = (req.url ?? SESSION_PREFIX).slice(SESSION_PREFIX.length) || '/';
    return this.forward(req, res, suffix, true);
  }

  private async forward(req: IncomingMessage, res: ServerResponse, suffix: string, refresh: boolean): Promise<void> {
    try {
      const session = await this.open();
      const method = req.method ?? 'GET';
      const pathname = suffix.split('?')[0];
      if ((pathname === '/' || pathname === '') && (method === 'GET' || method === 'HEAD')) {
        await this.entry(session, req.headers, res, refresh);
        return;
      }
      const upstream = this.send(`${session.path}${suffix}`, method, req.headers, session.cookie);
      upstream.on('response', async response => {
        if (response.statusCode === 401 && refresh && (method === 'GET' || method === 'HEAD')) {
          response.resume();
          this.expire(session);
          await this.forward(req, res, suffix, false).catch(error => this.fail(res, error));
          return;
        }
        this.relay(response, res);
      });
      upstream.on('error', error => this.fail(res, error));
      req.pipe(upstream);
    } catch (error) {
      this.fail(res, error);
    }
  }

  /** Relay the Xpra WebSocket to Verge over one upstream upgrade. */
  async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    // Browsers do not apply the same-origin policy to WebSocket handshakes, so this check is the only gate.
    const rejection = this.connection.requestRejection(req);
    if (rejection) {
      socket.end(`HTTP/1.1 ${rejection} ${STATUS_CODES[rejection]}\r\nconnection: close\r\n\r\n`);
      return;
    }
    try {
      const session = await this.open();
      const upstream = this.send(`${session.path}/?ticket=${encodeURIComponent(session.ticket)}`, 'GET', req.headers, session.cookie, true);
      upstream.on('upgrade', (response, upstreamSocket, upstreamHead) => {
        const lines = ['HTTP/1.1 101 Switching Protocols'];
        for (let index = 0; index < response.rawHeaders.length; index += 2) {
          lines.push(`${response.rawHeaders[index]}: ${response.rawHeaders[index + 1]}`);
        }
        socket.write(`${lines.join('\r\n')}\r\n\r\n`);
        if (upstreamHead.length) socket.write(upstreamHead);
        if (head.length) upstreamSocket.write(head);
        upstreamSocket.pipe(socket);
        socket.pipe(upstreamSocket);
        for (const stream of [socket, upstreamSocket]) {
          stream.on('error', () => { socket.destroy(); upstreamSocket.destroy(); });
          stream.on('close', () => { socket.destroy(); upstreamSocket.destroy(); });
        }
      });
      upstream.on('response', response => {
        // The ticket or cookie expired while the page stayed open; the client reconnects later.
        this.expire(session);
        socket.end(`HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\nconnection: close\r\n\r\n`);
      });
      upstream.on('error', () => socket.destroy());
      upstream.end();
    } catch {
      socket.destroy();
    }
  }
}
