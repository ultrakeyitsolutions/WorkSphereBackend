/** The module access record of a new company, opened by several people at the same moment (real database). */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import mongoose, { Types } from 'mongoose';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { DATABASE_START_TIMEOUT_MS, IsolatedDatabase, startIsolatedDatabase } from './helpers/isolated-database';

let database: IsolatedDatabase;
let CompanyModuleAccess: typeof import('../src/modules/companyadmin/module-access/module-access.model').CompanyModuleAccess;
let ModuleAccessService: typeof import('../src/modules/companyadmin/module-access/module-access.service').ModuleAccessService;

beforeAll(async () => {
    database = await startIsolatedDatabase();
    await mongoose.connect(database.uri, { autoIndex: false });
    ({ CompanyModuleAccess } = await import('../src/modules/companyadmin/module-access/module-access.model'));
    ({ ModuleAccessService } = await import('../src/modules/companyadmin/module-access/module-access.service'));
    await CompanyModuleAccess.createIndexes();
}, DATABASE_START_TIMEOUT_MS);

afterAll(async () => {
    vi.restoreAllMocks();
    await mongoose.disconnect();
    await database?.stop();
});

it('gives everyone the same single record', async () => {
    const companyId = new Types.ObjectId();
    const create = vi.spyOn(CompanyModuleAccess, 'create');
    const records = await Promise.all(Array.from({ length: 10 }, () => ModuleAccessService.getOrCreateCompanyModuleAccess(companyId)));
    expect(create.mock.calls.length).toBeGreaterThan(1); // the requests really did overlap
    expect(new Set(records.map((r) => String(r._id))).size).toBe(1);
    expect(await CompanyModuleAccess.countDocuments({ companyId })).toBe(1);
});

it('still reports other database errors', async () => {
    vi.spyOn(CompanyModuleAccess, 'create').mockRejectedValueOnce(new Error('database unavailable'));
    await expect(ModuleAccessService.getOrCreateCompanyModuleAccess(new Types.ObjectId())).rejects.toThrow('database unavailable');
});
