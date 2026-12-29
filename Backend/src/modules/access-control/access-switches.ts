/**
 * The simple On / Off switches at the endpoints ("closest setting wins", per company).
 *
 * Some actions are only checked once a platform rule is enforced (project-write, task-write,
 * member-permissions). A switch must work whatever those rules say, so while a company uses the
 * simple switches this answer is applied next to them:
 *
 *   OFF      the person, their team, department or company was turned off: refused, also for records
 *            they created or lead (Company Admins excepted)
 *   ON       turned on: allowed on the records the person takes part in
 *   DEFAULT  nobody set anything, or the company does not use the switches: nothing changes
 */
import { AppError } from '../../utils/AppError';
import { OrgPermissionEngine } from '../organization/permissions/org-permission-engine';
import type { ProjectActor } from './project-access.service';

export type SwitchState = 'ON' | 'OFF' | 'DEFAULT';

export const SWITCHED_OFF_MESSAGE = 'Your administrator has turned this off for you.';
export const switchedOff = () => new AppError(SWITCHED_OFF_MESSAGE, 403, { code: 'SWITCHED_OFF' });

/** Whether the company uses the switches (one small read per request). */
export const switchesOn = async (companyId: unknown): Promise<boolean> =>
    companyId ? OrgPermissionEngine.switchesOn(String(companyId)) : false;

export function switchOf(actor: ProjectActor, permission: string): SwitchState {
    if (actor.isAdmin || !actor.hasAccess || actor.org?.mode !== 'enforce') return 'DEFAULT';
    const decision = actor.org.decisions.get(permission);
    if (!decision?.closest) return 'DEFAULT';
    if (actor.revoked?.has(permission)) return 'OFF';
    if (actor.granted.has(permission)) return 'ON';
    if (decision.state === 'DENY') return 'OFF';
    // Clients never receive an organization grant.
    return decision.state === 'ALLOW' && !actor.isClient ? 'ON' : 'DEFAULT';
}
