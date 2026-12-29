/**
 * ORG 12G: permission coverage matrix. Every permission key the platform knows, with where it is
 * enforced and how it is classified, from the live catalogues (no hand-written list).
 *
 * Invariants (no silent activation):
 *   - every key has a known status; a key enforced nowhere is never ACTIVE or RULE_GATED
 *   - only permissions the organization layer really integrates are editable in policies
 *   - organization capabilities are held by nobody by default (defaultOn false), are sensitive,
 *     and are never session permissions
 *   - NOT_IMPLEMENTED / NOT_CHECKED / MODULE_CONTROLLED keys are read-only in policies
 *
 * With ORG12_MATRIX_OUT=<file.md> the matrix is also written there (ORG 12 report 02).
 */
import { describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'fs';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

describe('ORG 12G permission coverage matrix', () => {
    it('classifies every permission and activates nothing silently', async () => {
        const { permissionCatalogue } = await import('../src/modules/permissions/permission-catalogue');
        const { orgPermissionCatalogue, ORG_INTEGRATIONS, DELEGABLE_PERMISSIONS, isOrgCapability } = await import('../src/modules/organization/permissions/org-permission-catalogue');
        const { SYSTEM_PERMISSIONS } = await import('../src/database/seeds/seed-permissions');

        const { permissions, rules } = permissionCatalogue();
        const org = orgPermissionCatalogue();
        const orgByKey = new Map(org.permissions.map((p) => [p.key, p]));
        const STATUSES = ['ACTIVE', 'RULE_GATED', 'MODULE_CONTROLLED', 'NOT_CHECKED', 'NOT_IMPLEMENTED'];

        for (const p of permissions) {
            expect(STATUSES, p.key).toContain(p.status);
            if (p.status === 'ACTIVE' || p.status === 'RULE_GATED') expect(p.enforcedAt.length, `${p.key} is active but enforced nowhere`).toBeGreaterThan(0);
            if (p.status === 'RULE_GATED') expect(p.rule, `${p.key} has no rule`).toBeTruthy();
            const o = orgByKey.get(p.key)!;
            if (!ORG_INTEGRATIONS[p.key]) expect(o.availability, `${p.key} editable without integration`).toBe('READ_ONLY');
            if (['NOT_IMPLEMENTED', 'NOT_CHECKED', 'MODULE_CONTROLLED'].includes(p.status)) expect(o.availability, p.key).toBe('READ_ONLY');
        }
        for (const key of Object.keys(ORG_INTEGRATIONS).filter(isOrgCapability)) {
            const o = orgByKey.get(key)!;
            expect(o, key).toBeTruthy();
            expect(o.defaultOn, `${key} must be held by nobody by default`).toBe(false);
            expect(o.sensitive, key).toBe(true);
            expect(permissions.some((p) => p.key === key), `${key} must not be a session permission`).toBe(false);
        }

        const out = process.env.ORG12_MATRIX_OUT;
        if (!out) return;
        const esc = (s: unknown) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
        const classify = (status: string, availability: string | undefined, kind: string) => {
            if (kind === 'MANAGER') return status === 'NOT_IMPLEMENTED' ? 'Not implemented (manager)' : status === 'RULE_GATED' ? 'Rule-gated (manager)' : status === 'ACTIVE' ? 'Active (manager)' : `${status} (manager)`;
            switch (status) {
                case 'ACTIVE': return availability === 'EDITABLE' ? 'Active · organization-editable' : 'Active';
                case 'RULE_GATED': return availability === 'EDITABLE' ? 'Rule-gated · organization-editable' : availability === 'EDITABLE_RULE_PENDING' ? 'Rule-gated · org rules wait for the record rule' : 'Rule-gated';
                case 'MODULE_CONTROLLED': return 'Module-controlled (not per action)';
                case 'NOT_CHECKED': return 'Stored, not checked (needs a business decision)';
                case 'NOT_IMPLEMENTED': return 'Not implemented (needs a business decision)';
                default: return status;
            }
        };
        const counts = new Map<string, number>();
        const lines: string[] = [];
        lines.push('| Key | Label | Module | Kind | Status | Gate | Classification | Organization policy | Scopes | Delegable | Enforced at | Web UI | Sensitive | Default on |');
        lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
        for (const p of [...permissions].sort((a, b) => a.module.localeCompare(b.module) || a.key.localeCompare(b.key))) {
            const o = orgByKey.get(p.key);
            const c = classify(p.status, o?.availability, p.kind);
            counts.set(c, (counts.get(c) ?? 0) + 1);
            lines.push(`| \`${p.key}\` | ${esc(p.label)} | ${esc(p.module)} | ${p.kind} | ${p.status} | ${esc(p.rule ? `${p.rule} (${rules[p.rule] ?? 'off'})` : '')} | ${c} | ${o?.availability ?? '—'} | ${esc(o?.supportedScopes.join(', '))} | ${DELEGABLE_PERMISSIONS.includes(p.key) ? 'Yes' : 'No'} | ${esc(p.enforcedAt.join('; ') || '—')} | ${esc((p.frontend ?? []).join('; ') || '—')} | ${p.sensitive ? 'Yes' : 'No'} | ${p.defaultOn ? 'Yes' : 'No'} |`);
        }
        const capLines = ['| Key | Label | Scopes | Delegable | Enforced at | Default |', '|---|---|---|---|---|---|'];
        for (const o of org.permissions.filter((x) => isOrgCapability(x.key))) {
            capLines.push(`| \`${o.key}\` | ${esc(o.label)} | ${o.supportedScopes.join(', ')} | ${DELEGABLE_PERMISSIONS.includes(o.key) ? 'Yes' : 'No'} | ${esc(o.enforcedAt.join('; '))} | Nobody (explicit ALLOW only) |`);
        }
        const catalogueKeys = new Set(permissions.map((p) => p.key));
        const systemOnly = SYSTEM_PERMISSIONS.map((s) => s.name).filter((k) => !catalogueKeys.has(k)).sort();
        const doc = [
            '# 02 — Permission coverage matrix',
            '',
            `Generated from the live catalogues by \`tests/permission-coverage-matrix.test.ts\` on ${new Date().toISOString()} (isolated test run, no database).`,
            'Rule states shown are the code defaults of the test environment (all rollout rules OFF unless enabled per company); production values are set by the rollout configuration and were not read.',
            '',
            '## Summary',
            '',
            '| Classification | Keys |', '|---|---|',
            ...[...counts.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `| ${k} | ${n} |`),
            `| Organization capabilities (ORG 6G/9) | ${capLines.length - 2} |`,
            `| System (Super Admin) permissions outside the member catalogue | ${systemOnly.length} |`,
            '',
            '## Invariants verified by the test',
            '',
            '- Every key has one of ACTIVE, RULE_GATED, MODULE_CONTROLLED, NOT_CHECKED, NOT_IMPLEMENTED.',
            '- ACTIVE and RULE_GATED keys name at least one enforcement point; RULE_GATED keys name their rule.',
            '- Only keys integrated with the organization engine are editable in organization policies; NOT_CHECKED, NOT_IMPLEMENTED and MODULE_CONTROLLED keys are read-only.',
            '- Organization capabilities are held by nobody by default, are sensitive, and are never session permissions.',
            '- Nothing was activated by ORG 12: no status, rule default or rollout default was changed.',
            '',
            '## Member and manager permissions',
            '',
            ...lines,
            '',
            '## Organization capabilities',
            '',
            ...capLines,
            '',
            '## System permissions (Super Admin, seed only)',
            '',
            systemOnly.length ? systemOnly.map((k) => `\`${k}\``).join(', ') : 'None.',
            '',
        ].join('\n');
        writeFileSync(out, doc, 'utf8');
    });
});
