import { BlockList, isIP } from 'net';

/** `::ffff:1.2.3.4` (IPv4 seen through an IPv6 socket) → `1.2.3.4`. */
export function plainIp(ip: string | null | undefined): string {
    const value = String(ip ?? '').trim().toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(value);
    return mapped ? mapped[1] : value;
}

/** An address (`1.2.3.4`) or a range (`1.2.3.0/24`), cleaned up; null when it is neither. */
export function parseIpRule(input: string): string | null {
    const [address, bits, ...rest] = String(input ?? '').trim().split('/');
    const ip = plainIp(address);
    const version = isIP(ip);
    if (!version || rest.length) return null;
    if (bits === undefined) return ip;
    if (!/^\d{1,3}$/.test(bits)) return null;
    const n = Number(bits);
    // A range this wide would cover a large part of the internet: a typing mistake, not a rule.
    if (n < (version === 4 ? 8 : 16) || n > (version === 4 ? 32 : 128)) return null;
    return `${ip}/${n}`;
}

export function ipMatcher(rules: string[]): (ip: string | null | undefined) => boolean {
    const list = new BlockList();
    let size = 0;
    for (const rule of rules) {
        const clean = parseIpRule(rule);
        if (!clean) continue;
        const [address, bits] = clean.split('/');
        const type = isIP(address) === 6 ? 'ipv6' : 'ipv4';
        if (bits === undefined) list.addAddress(address, type);
        else list.addSubnet(address, Number(bits), type);
        size++;
    }
    return (ip) => {
        const value = plainIp(ip);
        const version = isIP(value);
        return size > 0 && version > 0 && list.check(value, version === 6 ? 'ipv6' : 'ipv4');
    };
}
