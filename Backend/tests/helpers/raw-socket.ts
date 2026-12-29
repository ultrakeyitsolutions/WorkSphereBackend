/**
 * A few lines of the Socket.IO wire protocol over Node's own WebSocket, so socket
 * authorization is tested through the real transport without a client dependency.
 */
export interface RawSocket {
    /** null when connected, otherwise the reason the server gave. */
    refused: string | null;
    emit: (event: string, payload?: unknown) => void;
    /** Resolves with the name of the first of these events to arrive, or null after the timeout. */
    waitFor: (events: string[], timeoutMs?: number) => Promise<string | null>;
    /** Sends an event and resolves with the server's acknowledgement. */
    ask: (event: string, payload?: unknown) => Promise<any>;
    /** Everything received so far for an event, oldest first. */
    payloads: (event: string) => any[];
    isOpen: () => boolean;
    close: () => void;
}

export function connectSocket(port: number, token: string): Promise<RawSocket> {
    return new Promise((resolve, reject) => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`);
        const received: string[] = [];
        const all: [string, any][] = [];
        const acks = new Map<number, (value: any) => void>();
        let nextAck = 0;
        const waiting = new Set<() => void>();
        let open = true;
        const client = (refused: string | null): RawSocket => ({
            refused,
            emit: (event, payload = {}) => socket.send(`42${JSON.stringify([event, payload])}`),
            waitFor: (events, timeoutMs = 15_000) => new Promise((done) => {
                const finish = (value: string | null) => { clearTimeout(timer); waiting.delete(look); done(value); };
                const look = () => {
                    const at = received.findIndex((name) => events.includes(name));
                    if (at >= 0) finish(received.splice(at, 1)[0]);
                };
                const timer = setTimeout(() => finish(null), timeoutMs);
                waiting.add(look);
                look();
            }),
            ask: (event, payload) => new Promise((done, fail) => {
                const id = nextAck++;
                const timer = setTimeout(() => fail(new Error(`No answer to ${event}`)), 10_000);
                acks.set(id, (value) => { clearTimeout(timer); done(value); });
                socket.send(`42${id}${JSON.stringify(payload === undefined ? [event] : [event, payload])}`);
            }),
            payloads: (event) => all.filter(([name]) => name === event).map(([, payload]) => payload),
            isOpen: () => open,
            close: () => socket.close(),
        });
        socket.onerror = () => reject(new Error('Socket connection failed'));
        socket.onclose = () => { open = false; };
        socket.onmessage = ({ data }) => {
            const text = String(data);
            if (text.startsWith('0')) socket.send(`40${JSON.stringify({ token: `Bearer ${token}` })}`);
            else if (text === '2') socket.send('3');
            else if (text.startsWith('40')) resolve(client(null));
            else if (text.startsWith('44')) { socket.close(); resolve(client(JSON.parse(text.slice(2)).message)); }
            else if (text.startsWith('41')) open = false;
            else if (text.startsWith('43')) {
                const at = text.indexOf('[');
                acks.get(Number(text.slice(2, at)))?.(JSON.parse(text.slice(at))[0]);
            } else if (text.startsWith('42')) {
                const [name, payload] = JSON.parse(text.slice(2));
                received.push(name);
                all.push([name, payload]);
                for (const look of [...waiting]) look();
            }
        };
    });
}
