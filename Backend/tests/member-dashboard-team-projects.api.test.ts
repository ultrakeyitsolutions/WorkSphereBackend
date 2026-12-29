/**
 * A project linked to a person's team shows on their dashboard, as it does on the Projects page;
 * a confidential one does not. Real Express app, isolated in-memory MongoDB, synthetic data only.
 */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { Types } from 'mongoose';
import { AccessFixture, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';

let f: AccessFixture;
beforeAll(async () => { f = await createAccessFixture(); }, DATABASE_START_TIMEOUT_MS);
afterAll(async () => { await f?.stop(); }, 60_000);

it('counts and lists team projects, except confidential ones', async () => {
    const { Team } = await import('../src/modules/teams/team.model');
    const { Project, ProjectSettings } = await import('../src/modules/companyadmin/projects/project.model');
    const projectId = await f.createProject();
    const secretId = await f.createProject();
    await ProjectSettings.updateOne({ projectId: new Types.ObjectId(secretId) }, { $set: { isConfidential: true } }, { upsert: true });

    const seen = async () => {
        const [overview, work, page] = await Promise.all([
            f.as('outsider', 'get', '/member/dashboard/overview'),
            f.as('outsider', 'get', '/member/dashboard/my-work'),
            f.as('outsider', 'get', '/company/projects'),
        ]);
        for (const r of [overview, work, page]) expect(r.status, JSON.stringify(r.body)).toBe(200);
        return {
            count: overview.body.data.projects.assignedTotal,
            tab: work.body.data.summary.projectsCount,
            listed: work.body.data.myProjects.map((p: any) => p.id),
            page: page.body.data.data.map((p: any) => p.id),
        };
    };
    expect(await seen()).toEqual({ count: 0, tab: 0, listed: [], page: [] });

    const { companyId } = (await Project.findById(projectId).lean()) as any;
    const team = await Team.create({
        companyId, name: 'Linked team', memberIds: [f.actors.outsider.userId], projectIds: [projectId, secretId], createdBy: f.actors.admin.userId,
    } as any);
    expect(await seen()).toEqual({ count: 1, tab: 1, listed: [projectId], page: [projectId] });

    await Team.updateOne({ _id: team._id }, { $set: { isArchived: true } });
    expect(await seen()).toEqual({ count: 0, tab: 0, listed: [], page: [] });
});
