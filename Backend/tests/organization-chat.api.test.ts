/**
 * Organization chat through the real Express app and Socket.IO server on an isolated database:
 * every conversation type with every kind of person, tenant isolation, removed members, attachments,
 * chat settings, plan add-ons and the Super Admin side.
 *
 * Engineering ─ Backend ─ team Delivery (lead teamLead, operator workspaceManager, member member)
 * Sales (outsider)                          Engineering's head: invitedManager. roleManager: no unit.
 */
import http from 'http';
import type { AddressInfo } from 'net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { type AccessFixture, type ActorName, createAccessFixture } from './helpers/access-fixture';
import { DATABASE_START_TIMEOUT_MS } from './helpers/isolated-database';
import { connectSocket, type RawSocket } from './helpers/raw-socket';

const oid = (id: string) => new Types.ObjectId(id);
const pause = (ms = 300) => new Promise((r) => setTimeout(r, ms));

describe('organization chat', () => {
    let f: AccessFixture;
    let m: any;
    let server: http.Server;
    let io: any;
    const sockets: RawSocket[] = [];
    let project = '';
    const d: Record<'engineering' | 'backend' | 'sales', string> = {} as any;
    let ownerToken = '';
    let supportToken = '';

    const id = (a: ActorName) => f.actors[a].userId;
    const open = (a: ActorName, type: string, target: string) => f.as(a, 'post', '/conversations/open', { type, id: target });
    const say = (a: ActorName, conversationId: string, text = 'hello', more: object = {}) => f.as(a, 'post', `/conversations/${conversationId}/messages`, { text, ...more });
    const read = (a: ActorName, conversationId: string) => f.as(a, 'get', `/conversations/${conversationId}/messages`);
    const list = async (a: ActorName) => (await f.as(a, 'get', '/conversations/all')).body.data as any[];
    const inList = async (a: ActorName, conversationId: string) => (await list(a)).find((c) => String(c.conversationId) === conversationId);
    const names = async (a: ActorName, query = '') => ((await f.as(a, 'get', `/conversations/directory?limit=50${query}`)).body.data?.items ?? []).map((p: any) => p.name).sort();
    const policy = (changes: object) => f.as('admin', 'put', '/conversations/policy', changes);
    const group = async (a: ActorName, members: ActorName[], more: object = {}) => {
        const res = await f.as(a, 'post', '/conversations/groups', { name: 'Launch', memberIds: members.map(id), ...more });
        return res;
    };
    const connect = async (a: ActorName) => {
        const socket = await connectSocket((server.address() as AddressInfo).port, f.actors[a].token);
        expect(socket.refused).toBeNull();
        sockets.push(socket);
        return socket;
    };
    const listen = async (a: ActorName) => {
        const socket = await connect(a);
        expect((await socket.ask('chat_subscribe')).success).toBe(true);
        return socket;
    };
    const upload = (over: object = {}) => m.FileModel.create({
        companyId: f.companyA._id, uploadedBy: oid(id('member')), originalName: 'a.png', storageKey: `k${Math.random()}`, storageUrl: 'http://127.0.0.1/a.png', mimeType: 'image/png',
        extension: 'png', size: 10, provider: 'CLOUDINARY', contextType: 'CHAT', processingStatus: 'READY', ...over,
    });
    const addOn = async (key: string, mode: string | null, extra = 0) => {
        const feature = await m.Feature.findOne({ key });
        await f.send(ownerToken, mode ? 'put' : 'delete', `/superadmin/companies/${f.companyId}/feature-overrides/${feature._id}`, mode ? { mode, extra } : undefined).expect(200);
    };

    beforeAll(async () => {
        process.env.ACCESS_RULES_ENFORCED = '';
        process.env.ACCESS_RULES_SHADOW = '';
        f = await createAccessFixture();
        (await import('../src/modules/organization/organization-rollout')).setOrganizationFoundationForTests('on');
        m = {
            ...(await import('../src/modules/chat')), ...(await import('../src/modules/files/file.model')), ...(await import('../src/modules/organization/department.model')),
            ...(await import('../src/modules/organization/department-membership.model')), ...(await import('../src/modules/teams/team.model')),
            ...(await import('../src/modules/teams/organization/team-membership.model')), ...(await import('../src/modules/super-admin/features/features.model')),
            ...(await import('../src/modules/companyadmin/settings/company-settings.model')), ...(await import('../src/modules/audit-logs/audit-log.service')),
            ...(await import('../src/modules/notifications/notification.event-bus')),
        };
        await Promise.all([m.Conversation, m.ConversationParticipant, m.ConversationReadState, m.ConversationMemberEvent, m.Message].map((x: any) => x.createIndexes()));
        const memberId = async (a: ActorName) => (await f.models.CompanyMember.findOne({ companyId: f.companyA._id, userId: oid(id(a)) }))!._id;
        const department = async (name: string, parent?: string) => String((await m.Department.create({
            companyId: f.companyA._id, name, normalizedName: name.toLowerCase(), createdBy: oid(id('admin')), parentDepartmentId: parent ? oid(parent) : null, nameKey: `${parent ?? 'root'}|${name.toLowerCase()}`,
        }))._id);
        d.engineering = await department('Engineering');
        d.backend = await department('Backend', d.engineering);
        d.sales = await department('Sales');
        const seat = async (a: ActorName, departmentId: string, organizationalPosition = 'MEMBER') => m.DepartmentMembership.create({
            companyId: f.companyA._id, departmentId: oid(departmentId), companyMemberId: await memberId(a), organizationalPosition, assignedBy: oid(id('admin')),
        });
        await seat('invitedManager', d.engineering, 'HEAD');
        await seat('member', d.backend);
        await seat('outsider', d.sales);
        await m.Team.updateOne({ _id: f.teamId }, { $set: { organizationDepartmentId: oid(d.backend), memberIds: [oid(id('member')), oid(id('workspaceManager'))] } });
        await m.TeamMembership.create({ companyId: f.companyA._id, teamId: oid(f.teamId), companyMemberId: await memberId('workspaceManager'), userId: oid(id('workspaceManager')), position: 'TEAM_OPERATOR' });
        project = await f.createProject();

        const { generateAccessToken } = await import('../src/utils/tokens');
        const role = await f.models.Role.findOne({ name: 'SUPER_ADMIN' });
        const staff = async (name: string, platformRole?: string) => {
            const u: any = await f.models.User.create({ name, email: `${name.toLowerCase()}@platform.example`, password: 'x', role: role!._id, platformRole } as any);
            return generateAccessToken({ userId: String(u._id), email: u.email, role: 'SUPER_ADMIN' } as any);
        };
        ownerToken = await staff('Olive');
        supportToken = await staff('Sam', 'SUPPORT');

        server = http.createServer(f.app);
        io = (await import('../src/sockets/socket-server')).initSocketServer(server);
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    }, DATABASE_START_TIMEOUT_MS);
    afterAll(async () => {
        await io?.close();
        await f?.stop();
    });
    beforeEach(async () => {
        await Promise.all([m.Conversation, m.ConversationParticipant, m.ConversationReadState, m.ConversationMemberEvent, m.Message].map((x: any) => x.deleteMany({})));
        await m.CompanySettings.updateMany({}, { $unset: { communication: 1 } });
    });
    afterEach(() => {
        sockets.splice(0).forEach((s) => s.close());
        vi.restoreAllMocks();
    });

    describe('channels', () => {
        const matrix: [string, () => string, ActorName[], ActorName[]][] = [
            ['PROJECT', () => project, ['member', 'teamLead', 'admin'], ['outsider', 'client', 'roleManager', 'otherAdmin', 'invitedManager']],
            ['DEPARTMENT', () => d.backend, ['member', 'teamLead', 'workspaceManager', 'invitedManager', 'admin'], ['outsider', 'client', 'roleManager', 'otherAdmin']],
            ['TEAM', () => f.teamId, ['member', 'teamLead', 'workspaceManager', 'invitedManager', 'admin'], ['outsider', 'client', 'roleManager', 'otherAdmin']],
        ];
        for (const [type, target, allowed, refused] of matrix) {
            it(`${type}: opens for its own people and those above them, and for nobody else`, async () => {
                const ids = new Set<string>();
                for (const a of allowed) {
                    const res = await open(a, type, target());
                    expect([a, res.status]).toEqual([a, 200]);
                    ids.add(res.body.data.conversationId);
                    expect([a, (await say(a, res.body.data.conversationId)).status]).toEqual([a, 201]);
                }
                expect(ids.size).toBe(1);
                const [conversationId] = [...ids];
                for (const a of refused) {
                    expect([a, (await open(a, type, target())).status]).toEqual([a, 403]);
                    for (const res of [await read(a, conversationId), await say(a, conversationId), await f.as(a, 'get', `/conversations/${conversationId}`), await f.as(a, 'get', `/conversations/${conversationId}/members`), await f.as(a, 'get', `/conversations/${conversationId}/search?q=hello`)]) {
                        expect([a, res.status]).toEqual([a, 403]);
                    }
                    expect(await inList(a, conversationId)).toBeUndefined();
                }
            });
        }

        it('heads reach departments and teams below them, not the ones beside them', async () => {
            expect((await open('invitedManager', 'DEPARTMENT', d.engineering)).status).toBe(200);
            expect((await open('invitedManager', 'DEPARTMENT', d.sales)).status).toBe(403);
            expect((await open('member', 'DEPARTMENT', d.engineering)).status).toBe(403);
            const units = async (a: ActorName, type: string) => (await f.as(a, 'get', `/conversations/units?type=${type}`)).body.data.items.map((u: any) => u.name);
            expect(await units('invitedManager', 'DEPARTMENT')).toEqual(['Backend', 'Engineering']);
            expect(await units('admin', 'DEPARTMENT')).toEqual(['Backend', 'Engineering', 'Sales']);
            expect(await units('outsider', 'DEPARTMENT')).toEqual(['Sales']);
            expect(await units('client', 'DEPARTMENT')).toEqual([]);
        });

        it('creates one channel when many people open it at once', async () => {
            const all = await Promise.all((['member', 'teamLead', 'admin', 'workspaceManager', 'invitedManager'] as ActorName[]).map((a) => open(a, 'TEAM', f.teamId)));
            expect(new Set(all.map((r) => r.body.data.conversationId)).size).toBe(1);
            expect(await m.Conversation.countDocuments({ type: 'TEAM' })).toBe(1);
        });

        it('shows members of the unit only', async () => {
            const { conversationId, memberCount } = (await open('member', 'TEAM', f.teamId)).body.data;
            const members = (await f.as('member', 'get', `/conversations/${conversationId}/members`)).body.data.items.map((p: any) => p.name).sort();
            expect(members).toEqual(['member', 'teamLead', 'workspaceManager']);
            expect(memberCount).toBe(3);
        });

        it('counts unread for members, not for those who only oversee', async () => {
            const { conversationId } = (await open('member', 'TEAM', f.teamId)).body.data;
            await say('member', conversationId);
            await say('member', conversationId);
            expect(await inList('teamLead', conversationId)).toMatchObject({ unreadCount: 2, isMember: true, lastMessage: { text: 'hello' } });
            expect(await inList('admin', conversationId)).toMatchObject({ unreadCount: 0, isMember: false });
            expect(await inList('member', conversationId)).toMatchObject({ unreadCount: 0 });
            await f.as('teamLead', 'post', `/conversations/${conversationId}/read`).expect(200);
            expect((await inList('teamLead', conversationId)).unreadCount).toBe(0);
            const { readers } = (await read('member', conversationId)).body.data;
            expect(readers.map((r: any) => r.name).sort()).toEqual(['member', 'teamLead']);
        });

        it('closes for somebody who leaves the team, at once and for sockets too', async () => {
            const { conversationId } = (await open('teamLead', 'TEAM', f.teamId)).body.data;
            const socket = await listen('workspaceManager');
            await say('teamLead', conversationId, 'before');
            expect(await socket.waitFor(['new_message'])).toBe('new_message');
            await m.Team.updateOne({ _id: f.teamId }, { $pull: { memberIds: oid(id('workspaceManager')) } });
            await m.TeamMembership.updateMany({}, { $set: { status: 'ENDED' } });
            try {
                await say('teamLead', conversationId, 'after');
                await pause();
                expect(socket.payloads('new_message').map((p) => p.message.text)).toEqual(['before']);
                expect((await read('workspaceManager', conversationId)).status).toBe(403);
                expect((await socket.ask('sync_messages', { conversationId, since: new Date(0).toISOString() })).success).toBe(false);
                expect((await socket.ask('send_message', { conversationId, text: 'x' })).success).toBe(false);
            } finally {
                await m.Team.updateOne({ _id: f.teamId }, { $addToSet: { memberIds: oid(id('workspaceManager')) } });
                await m.TeamMembership.updateMany({}, { $set: { status: 'ACTIVE' } });
            }
        });

        it('lets only managers write when so set; operators manage when the settings say so', async () => {
            const { conversationId } = (await open('member', 'TEAM', f.teamId)).body.data;
            const only = (a: ActorName) => f.as(a, 'patch', `/conversations/${conversationId}`, { postingPolicy: 'MANAGERS' });
            expect((await only('member')).status).toBe(403);
            await policy({ operatorsManageTeams: false }).expect(200);
            expect((await only('workspaceManager')).status).toBe(403);
            await policy({ operatorsManageTeams: true }).expect(200);
            expect((await only('workspaceManager')).status).toBe(200);
            expect((await say('member', conversationId)).status).toBe(403);
            expect((await say('workspaceManager', conversationId)).status).toBe(201);
            expect((await f.as('workspaceManager', 'patch', `/conversations/${conversationId}`, { name: 'Mine' })).status).toBe(400);
        });

        it('managers may remove a message, others only their own', async () => {
            const { conversationId } = (await open('member', 'TEAM', f.teamId)).body.data;
            const message = (await say('teamLead', conversationId, 'secret')).body.data._id;
            expect((await f.as('member', 'delete', `/messages/${message}`)).status).toBe(403);
            expect((await f.as('outsider', 'put', `/messages/${message}/reaction`, { emoji: '👍' })).status).toBe(403);
            expect((await f.as('member', 'put', `/messages/${message}/reaction`, { emoji: '👍' })).status).toBe(200);
            expect((await f.as('admin', 'delete', `/messages/${message}`)).status).toBe(200);
            expect(JSON.stringify((await read('member', conversationId)).body)).not.toContain('secret');
        });
    });

    describe('direct messages', () => {
        it('reach the people one works with and the admins, unless the settings widen it', async () => {
            expect(await names('member')).toEqual(['admin', 'teamLead', 'workspaceManager']);
            expect(await names('outsider')).toEqual(['admin']);
            expect(await names('client')).toEqual([]);
            expect(await names('admin')).toEqual(['invitedManager', 'member', 'otherAdmin', 'outsider', 'roleManager', 'teamLead', 'workspaceManager']);
            expect((await open('member', 'DIRECT', id('outsider'))).status).toBe(403);
            await policy({ directMessages: 'EVERYONE' }).expect(200);
            expect(await names('member')).toContain('outsider');
            expect((await open('member', 'DIRECT', id('outsider'))).status).toBe(200);
            expect((await open('member', 'DIRECT', id('client'))).status).toBe(403);
            expect((await open('member', 'DIRECT', id('member'))).status).toBe(403);
            expect((await open('member', 'DIRECT', String(new Types.ObjectId()))).status).toBe(403);
        });

        it('have one chat per pair, private to the two, with receipts', async () => {
            const both = await Promise.all([open('member', 'DIRECT', id('teamLead')), open('teamLead', 'DIRECT', id('member')), open('member', 'DIRECT', id('teamLead'))]);
            expect(both.map((r) => r.status)).toEqual([200, 200, 200]);
            const [conversationId, ...others] = [...new Set(both.map((r) => r.body.data.conversationId))] as string[];
            expect(others).toEqual([]);
            expect(await m.ConversationParticipant.countDocuments({ conversationId })).toBe(2);
            await say('member', conversationId, 'psst');
            for (const a of ['admin', 'workspaceManager', 'invitedManager', 'otherAdmin'] as ActorName[]) {
                expect([a, (await read(a, conversationId)).status]).toEqual([a, 403]);
                expect((await f.as(a, 'get', `/conversations/${conversationId}/members`)).status).not.toBe(200);
                expect(await inList(a, conversationId)).toBeUndefined();
            }
            expect(await inList('teamLead', conversationId)).toMatchObject({ unreadCount: 1, name: 'member' });
            await read('teamLead', conversationId);
            expect((await read('member', conversationId)).body.data.messages[0].readAt).toBeTruthy();
        });

        it('become read-only when switched off', async () => {
            const { conversationId } = (await open('member', 'DIRECT', id('teamLead'))).body.data;
            await say('member', conversationId, 'one');
            await policy({ directMessages: 'OFF' }).expect(200);
            expect((await say('member', conversationId)).status).toBe(403);
            expect((await read('member', conversationId)).status).toBe(200);
            expect((await open('teamLead', 'DIRECT', id('admin'))).status).toBe(403);
            expect(await names('member')).toEqual([]);
        });

        it('filters the directory by department, team and project only for those who may open them', async () => {
            expect(await names('member', `&unitType=TEAM&unitId=${f.teamId}`)).toEqual(['teamLead', 'workspaceManager']);
            expect(await names('admin', `&unitType=DEPARTMENT&unitId=${d.sales}`)).toEqual(['outsider']);
            expect((await f.as('member', 'get', `/conversations/directory?unitType=DEPARTMENT&unitId=${d.sales}`)).status).toBe(403);
            expect(await names('admin', '&search=lead')).toEqual(['teamLead']);
        });
    });

    describe('groups', () => {
        it('belong to their members; admins manage them', async () => {
            const res = await group('member', ['teamLead', 'workspaceManager'], { description: 'Plan the launch' });
            expect(res.status).toBe(201);
            const g = res.body.data.conversationId;
            const at = `/conversations/${g}`;
            expect(res.body.data).toMatchObject({ name: 'Launch', memberCount: 3, canManage: true });
            expect((await say('teamLead', g)).status).toBe(201);
            for (const a of ['outsider', 'admin', 'client', 'otherAdmin'] as ActorName[]) expect([a, (await read(a, g)).status]).toEqual([a, 403]);
            expect((await f.as('teamLead', 'patch', at, { name: 'x' })).status).toBe(403);
            expect((await f.as('teamLead', 'post', `${at}/members`, { userIds: [id('admin')] })).status).toBe(403);
            expect((await f.as('member', 'patch', at, { name: 'Launch 2' })).body.data.name).toBe('Launch 2');
            expect((await f.as('member', 'post', `${at}/members`, { userIds: [id('outsider')] })).status).toBe(403);
            expect((await f.as('member', 'post', `${at}/members`, { userIds: [id('client')] })).status).toBe(403);
            expect((await f.as('member', 'post', `${at}/members`, { userIds: [id('admin'), id('teamLead')] })).body.data.added).toEqual([id('admin')]);
            expect((await f.as('teamLead', 'delete', `${at}/members/${id('admin')}`)).status).toBe(403);
            expect((await f.as('member', 'patch', `${at}/members/${id('member')}`, { role: 'MEMBER' })).status).toBe(400);
            expect((await f.as('member', 'delete', `${at}/members/${id('teamLead')}`)).status).toBe(200);
            expect((await read('teamLead', g)).status).toBe(403);
            // The last admin leaves: the longest-standing member takes over.
            expect((await f.as('member', 'delete', `${at}/members/${id('member')}`)).status).toBe(200);
            expect((await f.as('workspaceManager', 'get', at)).body.data.canManage).toBe(true);
            const history = (await f.as('workspaceManager', 'get', `${at}/history`)).body.data.items.map((e: any) => `${e.event} ${e.name}`);
            expect(history.slice(0, 3).sort()).toEqual(['LEFT member', 'MADE_ADMIN workspaceManager', 'REMOVED teamLead']);
        });

        it('refuses people outside one\'s reach, other companies and too many', async () => {
            expect((await group('member', ['outsider'])).status).toBe(403);
            expect((await group('client', ['member'])).status).toBe(403);
            const stranger = await f.models.User.create({ name: 'Stranger', email: 'stranger@b.example', password: 'x', role: new Types.ObjectId(), companyId: f.companyB._id } as any);
            expect((await f.as('admin', 'post', '/conversations/groups', { name: 'X', memberIds: [String(stranger._id)] })).status).toBe(403);
            await policy({ maxGroupMembers: 2 }).expect(200);
            expect((await group('member', ['teamLead', 'admin'])).status).toBe(400);
            await policy({ groupCreators: 'ADMINS' }).expect(200);
            expect((await group('member', ['teamLead'])).status).toBe(403);
            await policy({ groupCreators: 'LEADERS' }).expect(200);
            expect((await group('member', ['teamLead'])).status).toBe(403);
            expect((await group('teamLead', ['member'])).status).toBe(201);
        });

        it('hides earlier messages from new members when so set', async () => {
            await policy({ newMembersSeeHistory: false }).expect(200);
            const g = (await group('member', ['teamLead'])).body.data.conversationId;
            await say('member', g, 'old secret');
            await pause(20);
            await f.as('member', 'post', `/conversations/${g}/members`, { userIds: [id('workspaceManager')] }).expect(200);
            expect(JSON.stringify(await inList('workspaceManager', g))).not.toContain('old secret');
            expect((await read('workspaceManager', g)).body.data.messages).toEqual([]);
            expect((await f.as('workspaceManager', 'get', `/conversations/${g}/search?q=secret`)).body.data).toEqual([]);
            await say('member', g, 'new');
            expect((await read('workspaceManager', g)).body.data.messages.map((x: any) => x.text)).toEqual(['new']);
            expect((await read('teamLead', g)).body.data.messages).toHaveLength(2);
        });

        it('Company Admins see names and sizes of all groups and may archive, without reading', async () => {
            const g = (await group('member', ['teamLead'])).body.data.conversationId;
            await say('member', g, 'private words');
            const all = await f.as('admin', 'get', '/conversations/groups');
            expect(all.body.data.items).toMatchObject([{ name: 'Launch', memberCount: 2, createdBy: 'member' }]);
            expect(JSON.stringify(all.body)).not.toContain('private words');
            expect((await f.as('member', 'get', '/conversations/groups')).status).toBe(403);
            expect((await f.as('admin', 'get', `/conversations/${g}/members`)).body.data.items).toHaveLength(2);
            expect((await f.as('admin', 'post', `/conversations/${g}/members`, { userIds: [id('admin')] })).status).toBe(403);
            expect((await f.as('admin', 'delete', `/conversations/${g}`)).status).toBe(200);
            expect((await read('member', g)).status).toBe(403);
            expect(await inList('member', g)).toBeUndefined();
        });
    });

    describe('attachments', () => {
        it('come only from their uploader and open only for the conversation', async () => {
            const { conversationId } = (await open('member', 'TEAM', f.teamId)).body.data;
            const own = await upload();
            const foreign = await upload({ uploadedBy: oid(id('outsider')), contextType: 'OTHER' });
            expect((await f.as('teamLead', 'get', `/files/${own._id}`)).status).toBe(403);
            expect((await say('member', conversationId, '', { messageType: 'IMAGE', fileId: String(foreign._id) })).status).not.toBe(201);
            expect((await say('member', conversationId, '', { messageType: 'IMAGE', fileId: String(own._id) })).status).toBe(201);
            expect((await f.as('teamLead', 'get', `/files/${own._id}`)).status).toBe(200);
            expect((await f.as('invitedManager', 'get', `/files/${own._id}`)).status).toBe(200);
            expect((await f.as('outsider', 'get', `/files/${own._id}`)).status).toBe(403);
            // Forwarded to a group: opens for its members too.
            const g = (await group('member', ['admin'])).body.data.conversationId;
            expect((await say('member', g, '', { messageType: 'IMAGE', fileId: String(own._id), forwarded: true })).status).toBe(201);
            const { default: request } = await import('supertest');
            const put = (a: ActorName) => request(f.app).post('/api/v1/files/upload').set('Authorization', `Bearer ${f.actors[a].token}`).field('contextType', 'CHAT').field('contextId', conversationId).attach('file', Buffer.from('x'), 'a.txt');
            const refused = await put('outsider');
            expect([refused.status, refused.body.message]).toEqual([403, 'You cannot add files to this conversation']);
        });

        it('a group picture must be the person\'s own image', async () => {
            const [own, foreign, pdf] = [await upload(), await upload({ uploadedBy: oid(id('outsider')) }), await upload({ mimeType: 'application/pdf' })];
            expect((await group('member', ['teamLead'], { imageFileId: String(foreign._id) })).status).toBe(400);
            expect((await group('member', ['teamLead'], { imageFileId: String(pdf._id) })).status).toBe(400);
            const made = await group('member', ['teamLead'], { imageFileId: String(own._id) });
            expect(made.body.data.imageUrl).toBeTruthy();
            expect((await f.as('teamLead', 'get', `/files/${own._id}`)).status).toBe(200);
        });
    });

    describe('sockets', () => {
        it('deliver to everyone who may see it, once, and to nobody else', async () => {
            const { conversationId } = (await open('member', 'TEAM', f.teamId)).body.data;
            const [sender, second, lead, head, outsider, foreign] = [await listen('member'), await listen('member'), await listen('teamLead'), await listen('invitedManager'), await listen('outsider'), await listen('otherAdmin')];
            for (const s of [outsider, foreign]) expect((await s.ask('join_conversation', { conversationId })).success).toBe(false);
            const sent = await sender.ask('send_message', { conversationId, text: 'live', clientMessageId: 'c1' });
            expect(sent.success).toBe(true);
            expect((await sender.ask('send_message', { conversationId, text: 'live', clientMessageId: 'c1' })).success).toBe(true);
            for (const s of [second, lead, head]) expect(await s.waitFor(['new_message'], 5000)).toBe('new_message');
            lead.emit('typing_start', { conversationId });
            outsider.emit('typing_start', { conversationId });
            expect(await sender.waitFor(['user_typing'], 5000)).toBe('user_typing');
            lead.emit('message_read', { conversationId });
            expect(await sender.waitFor(['message_read'], 5000)).toBe('message_read');
            await pause();
            expect(sender.payloads('new_message')).toHaveLength(0);
            for (const s of [second, lead, head]) expect(s.payloads('new_message')).toHaveLength(1);
            for (const s of [outsider, foreign]) expect([...s.payloads('new_message'), ...s.payloads('user_typing'), ...s.payloads('message_read')]).toEqual([]);
            expect(sender.payloads('user_typing').map((p) => p.userId)).toEqual([id('teamLead')]);
            expect(sender.payloads('message_read')[0]).toMatchObject({ conversationId, readBy: id('teamLead') });
        });

        it('return missed messages after a reconnection', async () => {
            const { conversationId } = (await open('member', 'DIRECT', id('teamLead'))).body.data;
            await say('member', conversationId, 'first');
            await pause(20);
            const since = new Date().toISOString();
            await say('member', conversationId, 'missed');
            const answer = await (await listen('teamLead')).ask('sync_messages', { conversationId, since });
            expect(answer.messages.map((x: any) => x.text)).toEqual(['missed']);
            const outsider = await listen('outsider');
            expect((await outsider.ask('sync_messages', { conversationId, since })).success).toBe(false);
            expect((await outsider.ask('sync_messages', { conversationId: { $ne: null }, since })).success).toBe(false);
        });

        it('refuse a member whose access to chat is off, as the REST API does', async () => {
            const { conversationId } = (await open('member', 'TEAM', f.teamId)).body.data;
            const socket = await listen('teamLead');
            const { ModuleAccessService } = await import('../src/modules/companyadmin/module-access/module-access.service');
            vi.spyOn(ModuleAccessService, 'isModuleAllowed').mockImplementation(async (_c: any, module: any, user: any) => !(module === 'chat' && String(user) === id('teamLead')));
            expect((await socket.ask('chat_subscribe')).success).toBe(false);
            expect((await socket.ask('join_conversation', { conversationId })).success).toBe(false);
            expect((await socket.ask('send_message', { conversationId, text: 'x' })).success).toBe(false);
        });

        it('tell a removed person that the group is gone', async () => {
            const g = (await group('member', ['teamLead', 'workspaceManager'])).body.data.conversationId;
            const socket = await listen('teamLead');
            await f.as('member', 'delete', `/conversations/${g}/members/${id('teamLead')}`).expect(200);
            expect(await socket.waitFor(['conversation_updated'], 5000)).toBe('conversation_updated');
            expect(socket.payloads('conversation_updated')).toEqual([{ conversationId: g, action: 'REMOVED' }]);
            await say('member', g, 'later');
            await pause();
            expect(socket.payloads('new_message')).toEqual([]);
        });
    });

    it('notifies members about the first unread message only, never muted people or overseers', async () => {
        const publish = vi.spyOn(m.NotificationEventBus.getInstance(), 'publish').mockImplementation((() => undefined) as any);
        const told = () => publish.mock.calls.filter(([e]: any) => e.type === 'CHAT_MESSAGE').map(([e]: any) => [...e.recipientIds].sort());
        const { conversationId } = (await open('member', 'TEAM', f.teamId)).body.data;
        await f.as('workspaceManager', 'put', `/conversations/${conversationId}/mute`, { muted: true }).expect(200);
        await say('member', conversationId, 'one');
        await pause();
        expect(told()).toEqual([[id('teamLead')]]);
        await say('member', conversationId, 'two');
        await pause();
        expect(told()).toHaveLength(1);
        await f.as('teamLead', 'post', `/conversations/${conversationId}/read`).expect(200);
        await say('member', conversationId, 'three');
        await pause();
        expect(told()).toHaveLength(2);
    });

    it('keeps project one-to-one chats as they were, and closes them with the project', async () => {
        const made = await f.as('member', 'post', '/conversations', { projectId: project, participantId: id('teamLead') });
        expect(made.status).toBeLessThan(300);
        await open('member', 'DIRECT', id('teamLead'));
        await open('member', 'TEAM', f.teamId);
        const old = (await f.as('member', 'get', '/conversations')).body.data;
        expect(old).toHaveLength(1);
        const conversationId = String(old[0].conversationId);
        expect(old[0]).toMatchObject({ project: { _id: project }, otherParticipant: { name: 'teamLead' } });
        expect((await say('member', conversationId)).status).toBe(201);
        expect(await inList('teamLead', conversationId)).toMatchObject({ type: 'PRIVATE', unreadCount: 1 });
        expect((await read('admin', conversationId)).status).toBe(403);
        await m.Team.updateOne({ _id: f.teamId }, { $pull: { projectIds: oid(project) } });
        try {
            expect((await read('teamLead', conversationId)).status).toBe(403);
            expect((await f.as('teamLead', 'get', '/conversations')).body.data).toEqual([]);
        } finally {
            await m.Team.updateOne({ _id: f.teamId }, { $addToSet: { projectIds: oid(project) } });
        }
    });

    it('chat settings belong to Company Admins', async () => {
        for (const a of ['member', 'invitedManager', 'client', 'otherAdmin'] as ActorName[]) {
            expect([a, (await f.as(a, 'get', '/conversations/policy')).status]).toEqual([a, 403]);
            expect([a, (await f.as(a, 'put', '/conversations/policy', { directMessages: 'EVERYONE' })).status]).toEqual([a, 403]);
        }
        expect((await policy({ locked: false })).status).toBe(400);
        expect((await policy({ maxGroupMembers: 1 })).status).toBe(400);
        await policy({ teamChannels: false }).expect(200);
        expect((await open('member', 'TEAM', f.teamId)).status).toBe(403);
        expect((await f.as('member', 'get', '/conversations/capabilities')).body.data).toMatchObject({ team: false, department: true, direct: true, group: true });
    });

    describe('Super Admin', () => {
        const platform = (method: any, path: string, body?: object, token = ownerToken) => f.send(token, method, `/superadmin/communications${path}`, body);

        it('sees numbers and add-ons, never messages', async () => {
            const { conversationId } = (await open('member', 'TEAM', f.teamId)).body.data;
            await say('member', conversationId, 'confidential words');
            const [overview, companies, one] = await Promise.all([platform('get', '/overview'), platform('get', '/companies?search=access-a'), platform('get', `/companies/${f.companyId}`)]);
            expect(overview.body.data).toMatchObject({ conversations: { TEAM: 1 }, activeCompanies: 1 });
            expect(overview.body.data.addOns.map((x: any) => x.key)).toEqual(['CHAT', 'DIRECT_MESSAGES', 'ORGANIZATION_CHAT', 'CHAT_GROUPS']);
            expect(companies.body.data.items).toMatchObject([{ companyId: f.companyId, chatEnabled: true, conversations: { TEAM: 1 } }]);
            expect(one.body.data).toMatchObject({ last30Days: { messages: 1, people: 1 }, policy: { directMessages: 'SHARED_UNITS' } });
            expect(JSON.stringify([overview.body, companies.body, one.body])).not.toContain('confidential');
            expect((await f.send(ownerToken, 'get', `/conversations/${conversationId}/messages`)).status).toBeGreaterThanOrEqual(400);
        });

        it('is for platform staff; support may look but not change', async () => {
            for (const a of ['admin', 'member'] as ActorName[]) expect((await f.as(a, 'get', '/superadmin/communications/overview')).status).toBe(403);
            expect((await platform('get', `/companies/${f.companyId}`, undefined, supportToken)).status).toBe(200);
            expect((await platform('put', `/companies/${f.companyId}/policy`, { locked: true }, supportToken)).status).toBe(403);
            expect((await platform('get', '/companies/nope')).status).toBe(404);
        });

        it('can set and lock the settings of a company', async () => {
            const res = await platform('put', `/companies/${f.companyId}/policy`, { locked: true, directMessages: 'OFF' });
            expect(res.body.data.policy).toMatchObject({ locked: true, directMessages: 'OFF' });
            expect((await policy({ directMessages: 'EVERYONE' })).status).toBe(403);
            expect((await open('member', 'DIRECT', id('teamLead'))).status).toBe(403);
            await platform('put', `/companies/${f.companyId}/policy`, { locked: false }).expect(200);
            expect((await policy({ directMessages: 'EVERYONE' })).status).toBe(200);
        });

        it('add-ons switch each kind of chat off and on, and limit groups even at the same moment', async () => {
            const direct = (await open('member', 'DIRECT', id('teamLead'))).body.data.conversationId;
            try {
                await addOn('DIRECT_MESSAGES', 'EXCLUDE');
                await addOn('ORGANIZATION_CHAT', 'EXCLUDE');
                expect((await open('member', 'DIRECT', id('teamLead'))).status).toBe(403);
                expect((await say('member', direct)).status).toBe(403);
                expect((await open('member', 'TEAM', f.teamId)).status).toBe(403);
                expect((await open('member', 'DEPARTMENT', d.backend)).status).toBe(403);
                expect((await open('member', 'PROJECT', project)).status).toBe(200);
                await addOn('CHAT_GROUPS', 'EXCLUDE');
                expect((await group('member', ['teamLead'])).status).toBe(403);
            } finally {
                for (const key of ['DIRECT_MESSAGES', 'ORGANIZATION_CHAT', 'CHAT_GROUPS']) await addOn(key, null);
            }
            expect((await say('member', direct)).status).toBe(201);
            const { PlanFeature } = await import('../src/modules/super-admin/plan-features/plan-features.model');
            const { EntitlementService } = await import('../src/services/entitlement.service');
            const feature = await m.Feature.findOne({ key: 'CHAT_GROUPS' });
            await PlanFeature.updateMany({ featureId: feature._id }, { $set: { limitType: 'LIMITED', value: 2 } });
            EntitlementService.clearAllCache();
            const made = await Promise.all([1, 2, 3, 4].map(() => group('member', ['teamLead'])));
            expect(made.map((r) => r.status).sort()).toEqual([201, 201, 403, 403]);
            await PlanFeature.updateMany({ featureId: feature._id }, { $set: { limitType: 'UNLIMITED', value: null } });
            EntitlementService.clearAllCache();
        });
    });
});
