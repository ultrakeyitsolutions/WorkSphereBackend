import { randomInt } from 'crypto';

/** 14-char (or longer) temporary password that always meets the strong-password rules. */
export function generateTemporaryPassword(minLength = 0): string {
    const sets = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnpqrstuvwxyz', '23456789', '!@#$%&*?'];
    const all = sets.join('');
    const chars = sets.map((set) => set[randomInt(set.length)]);
    while (chars.length < Math.max(14, minLength)) chars.push(all[randomInt(all.length)]);
    for (let i = chars.length - 1; i > 0; i--) {
        const j = randomInt(i + 1);
        [chars[i], chars[j]] = [chars[j], chars[i]];
    }
    return chars.join('');
}
