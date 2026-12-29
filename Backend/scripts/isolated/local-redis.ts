/**
 * ORG 12.1A: a small in-memory Redis for the isolated environment (no Redis binary is installed and
 * no hosted Redis may be used). Speaks RESP2 on 127.0.0.1 and implements the commands the backend
 * uses: strings with expiry (GET SET[EX|PX|NX|XX] SETEX DEL UNLINK EXISTS INCR INCRBY EXPIRE PEXPIRE
 * TTL PTTL KEYS MGET), MULTI/EXEC, PUBLISH/SUBSCRIBE/PSUBSCRIBE, PING, SELECT, INFO, CLIENT, and
 * EVAL for the two compare-and-act scripts the backend runs (renew a lock it owns, release a lock it
 * owns) plus the invitation rate-limit counter. Everything else answers an error, which the
 * backend's Redis callers already treat as "Redis unavailable".
 */
import net from 'net';

type Value = { v: string; exp: number | null };
type ConnState = { queue: string[][] | null; resp3: boolean };
const enc = {
    simple: (s: string) => `+${s}\r\n`,
    err: (s: string) => `-${s}\r\n`,
    int: (n: number) => `:${n}\r\n`,
    bulk: (s: string | null) => (s === null ? '$-1\r\n' : `$${Buffer.byteLength(s)}\r\n${s}\r\n`),
    arr: (items: string[]) => `*${items.length}\r\n${items.join('')}`,
    /** RESP3 out-of-band frame (pub/sub) when the connection negotiated protocol 3. */
    push: (items: string[], resp3: boolean) => `${resp3 ? '>' : '*'}${items.length}\r\n${items.join('')}`,
    map: (pairs: Array<[string, string]>) => `%${pairs.length}\r\n${pairs.map(([k, v]) => k + v).join('')}`,
};

function parse(buffer: Buffer): { args: string[]; rest: Buffer } | null {
    if (!buffer.length) return null;
    if (buffer[0] !== 42 /* * */) {
        const end = buffer.indexOf('\r\n');
        if (end < 0) return null;
        return { args: buffer.subarray(0, end).toString().trim().split(/\s+/), rest: buffer.subarray(end + 2) };
    }
    let pos = buffer.indexOf('\r\n');
    if (pos < 0) return null;
    const count = Number(buffer.subarray(1, pos).toString());
    pos += 2;
    const args: string[] = [];
    for (let i = 0; i < count; i++) {
        const lineEnd = buffer.indexOf('\r\n', pos);
        if (lineEnd < 0) return null;
        const len = Number(buffer.subarray(pos + 1, lineEnd).toString());
        const start = lineEnd + 2;
        if (buffer.length < start + len + 2) return null;
        args.push(buffer.subarray(start, start + len).toString());
        pos = start + len + 2;
    }
    return { args, rest: buffer.subarray(pos) };
}

const globToRegex = (glob: string) => new RegExp(`^${glob.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);

export class LocalRedis {
    private data = new Map<string, Value>();
    private channels = new Map<string, Set<net.Socket>>();
    private patterns = new Map<string, Set<net.Socket>>();
    private protocols = new Map<net.Socket, ConnState>();
    private server: net.Server | null = null;
    commands = 0;

    private live(key: string): Value | undefined {
        const item = this.data.get(key);
        if (item && item.exp !== null && item.exp <= Date.now()) { this.data.delete(key); return undefined; }
        return item;
    }

    private exec(args: string[], socket: net.Socket, state: ConnState): string {
        const [raw, ...a] = args;
        const cmd = (raw ?? '').toUpperCase();
        this.commands++;
        if (state.queue && !['EXEC', 'DISCARD', 'MULTI'].includes(cmd)) { state.queue.push(args); return enc.simple('QUEUED'); }
        switch (cmd) {
            case 'PING': return a.length ? enc.bulk(a[0]) : enc.simple('PONG');
            case 'SELECT': case 'AUTH': case 'READONLY': return enc.simple('OK');
            case 'HELLO': {
                const proto = a[0] ? Number(a[0]) : 2;
                if (proto !== 2 && proto !== 3) return enc.err('NOPROTO unsupported protocol version');
                state.resp3 = proto === 3;
                const pairs: Array<[string, string]> = [
                    [enc.bulk('server'), enc.bulk('redis')], [enc.bulk('version'), enc.bulk('7.0.0')], [enc.bulk('proto'), enc.int(proto)],
                    [enc.bulk('id'), enc.int(1)], [enc.bulk('mode'), enc.bulk('standalone')], [enc.bulk('role'), enc.bulk('master')], [enc.bulk('modules'), enc.arr([])],
                ];
                return state.resp3 ? enc.map(pairs) : enc.arr(pairs.flat());
            }
            case 'CLIENT': return (a[0] ?? '').toUpperCase() === 'GETNAME' ? enc.bulk(null) : enc.simple('OK');
            case 'INFO': return enc.bulk('# Server\r\nredis_version:7.0.0-isolated\r\nredis_mode:standalone\r\n# Replication\r\nrole:master\r\n# Keyspace\r\n');
            case 'COMMAND': return enc.arr([]);
            case 'QUIT': setImmediate(() => socket.end()); return enc.simple('OK');
            case 'GET': { const v = this.live(a[0]); return enc.bulk(v ? v.v : null); }
            case 'MGET': return enc.arr(a.map((k) => enc.bulk(this.live(k)?.v ?? null)));
            case 'SET': {
                const [key, value, ...opts] = a;
                let exp: number | null = null; let nx = false; let xx = false; let get = false;
                for (let i = 0; i < opts.length; i++) {
                    const o = opts[i].toUpperCase();
                    if (o === 'EX') exp = Date.now() + Number(opts[++i]) * 1000;
                    else if (o === 'PX') exp = Date.now() + Number(opts[++i]);
                    else if (o === 'NX') nx = true;
                    else if (o === 'XX') xx = true;
                    else if (o === 'GET') get = true;
                    else if (o === 'KEEPTTL') exp = this.live(key)?.exp ?? null;
                }
                const existing = this.live(key);
                if ((nx && existing) || (xx && !existing)) return get ? enc.bulk(existing?.v ?? null) : enc.bulk(null);
                this.data.set(key, { v: value, exp });
                return get ? enc.bulk(existing?.v ?? null) : enc.simple('OK');
            }
            case 'SETEX': this.data.set(a[0], { v: a[2], exp: Date.now() + Number(a[1]) * 1000 }); return enc.simple('OK');
            case 'PSETEX': this.data.set(a[0], { v: a[2], exp: Date.now() + Number(a[1]) }); return enc.simple('OK');
            case 'DEL': case 'UNLINK': return enc.int(a.reduce((n, k) => n + (this.live(k) && this.data.delete(k) ? 1 : 0), 0));
            case 'EXISTS': return enc.int(a.filter((k) => this.live(k)).length);
            case 'INCR': case 'INCRBY': case 'DECR': case 'DECRBY': {
                const by = cmd === 'INCR' ? 1 : cmd === 'DECR' ? -1 : cmd === 'INCRBY' ? Number(a[1]) : -Number(a[1]);
                const cur = this.live(a[0]);
                const next = Number(cur?.v ?? 0) + by;
                if (!Number.isFinite(next)) return enc.err('ERR value is not an integer or out of range');
                this.data.set(a[0], { v: String(next), exp: cur?.exp ?? null });
                return enc.int(next);
            }
            case 'EXPIRE': case 'PEXPIRE': {
                const cur = this.live(a[0]);
                if (!cur) return enc.int(0);
                cur.exp = Date.now() + Number(a[1]) * (cmd === 'EXPIRE' ? 1000 : 1);
                return enc.int(1);
            }
            case 'TTL': case 'PTTL': {
                const cur = this.live(a[0]);
                if (!cur) return enc.int(-2);
                if (cur.exp === null) return enc.int(-1);
                const ms = cur.exp - Date.now();
                return enc.int(cmd === 'TTL' ? Math.ceil(ms / 1000) : ms);
            }
            case 'KEYS': { const re = globToRegex(a[0] ?? '*'); return enc.arr([...this.data.keys()].filter((k) => this.live(k) && re.test(k)).map((k) => enc.bulk(k))); }
            case 'SCAN': { const i = a.findIndex((x) => x.toUpperCase() === 'MATCH'); const re = globToRegex(i >= 0 ? a[i + 1] : '*'); return `*2\r\n${enc.bulk('0')}${enc.arr([...this.data.keys()].filter((k) => this.live(k) && re.test(k)).map((k) => enc.bulk(k)))}`; }
            case 'FLUSHDB': case 'FLUSHALL': this.data.clear(); return enc.simple('OK');
            case 'MULTI': state.queue = []; return enc.simple('OK');
            case 'DISCARD': state.queue = null; return enc.simple('OK');
            case 'EXEC': {
                const queued = state.queue ?? [];
                state.queue = null;
                return enc.arr(queued.map((q) => this.exec(q, socket, state)));
            }
            case 'PUBLISH': {
                let n = 0;
                for (const s of this.channels.get(a[0]) ?? []) { s.write(enc.push([enc.bulk('message'), enc.bulk(a[0]), enc.bulk(a[1])], !!this.protocols.get(s)?.resp3)); n++; }
                for (const [p, subs] of this.patterns) if (globToRegex(p).test(a[0])) for (const s of subs) { s.write(enc.push([enc.bulk('pmessage'), enc.bulk(p), enc.bulk(a[0]), enc.bulk(a[1])], !!this.protocols.get(s)?.resp3)); n++; }
                return enc.int(n);
            }
            case 'SUBSCRIBE': case 'PSUBSCRIBE': {
                const map = cmd === 'SUBSCRIBE' ? this.channels : this.patterns;
                return a.map((c, i) => {
                    if (!map.has(c)) map.set(c, new Set());
                    map.get(c)!.add(socket);
                    return enc.push([enc.bulk(cmd.toLowerCase()), enc.bulk(c), enc.int(i + 1)], state.resp3);
                }).join('');
            }
            case 'UNSUBSCRIBE': case 'PUNSUBSCRIBE': {
                const map = cmd === 'UNSUBSCRIBE' ? this.channels : this.patterns;
                const list = a.length ? a : [...map.keys()];
                return list.map((c) => { map.get(c)?.delete(socket); return enc.push([enc.bulk(cmd.toLowerCase()), enc.bulk(c), enc.int(0)], state.resp3); }).join('') || enc.push([enc.bulk(cmd.toLowerCase()), enc.bulk(null), enc.int(0)], state.resp3);
            }
            case 'EVAL': return this.evalScript(a[0], Number(a[1]), a.slice(2));
            default: return enc.err(`ERR command ${cmd} is not supported by the isolated Redis adapter`);
        }
    }

    /** The backend's Lua scripts, recognised by what they do. */
    private evalScript(script: string, numKeys: number, rest: string[]): string {
        const keys = rest.slice(0, numKeys);
        const argv = rest.slice(numKeys);
        const s = script.replace(/\s+/g, ' ').toLowerCase();
        const owner = this.live(keys[0])?.v;
        if (s.includes("'get', keys[1]) == argv[1]") || s.includes('"get", keys[1]) == argv[1]')) {
            if (s.includes('pexpire')) {
                if (owner !== argv[0]) return enc.int(0);
                this.data.get(keys[0])!.exp = Date.now() + Number(argv[1]);
                return enc.int(1);
            }
            if (s.includes("'del'") || s.includes('"del"')) return enc.int(owner === argv[0] && this.data.delete(keys[0]) ? 1 : 0);
        }
        if (s.includes('incrby') || s.includes('incr')) {
            // Invitation rate limit: KEYS[1] counter, ARGV increment, limit, ttl seconds → {allowed, count, ttl}
            const [increment, limit, ttl] = argv.map(Number);
            const cur = this.live(keys[0]);
            const count = Number(cur?.v ?? 0);
            if (count + increment > limit) {
                const left = cur?.exp ? Math.ceil((cur.exp - Date.now()) / 1000) : ttl;
                return enc.arr([enc.int(0), enc.int(count), enc.int(left)]);
            }
            const exp = cur?.exp ?? Date.now() + ttl * 1000;
            this.data.set(keys[0], { v: String(count + increment), exp });
            return enc.arr([enc.int(1), enc.int(count + increment), enc.int(Math.ceil((exp - Date.now()) / 1000))]);
        }
        return enc.err('ERR this script is not supported by the isolated Redis adapter');
    }

    listen(port: number): Promise<void> {
        this.server = net.createServer((socket) => {
            let buffer = Buffer.alloc(0);
            const state: ConnState = { queue: null, resp3: false };
            this.protocols.set(socket, state);
            socket.on('data', (chunk) => {
                buffer = Buffer.concat([buffer, chunk]);
                for (;;) {
                    const parsed = parse(buffer);
                    if (!parsed) break;
                    buffer = parsed.rest;
                    if (parsed.args.length) socket.write(this.exec(parsed.args, socket, state));
                }
            });
            const drop = () => { this.protocols.delete(socket); for (const m of [this.channels, this.patterns]) for (const set of m.values()) set.delete(socket); };
            socket.on('close', drop);
            socket.on('error', drop);
        });
        return new Promise((resolve, reject) => {
            this.server!.once('error', reject);
            this.server!.listen(port, '127.0.0.1', () => resolve());
        });
    }

    close(): Promise<void> {
        return new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    }
}
