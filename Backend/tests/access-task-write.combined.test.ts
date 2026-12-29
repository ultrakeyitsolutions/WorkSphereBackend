import { vi } from 'vitest';

// Never read the developer's .env from this test.
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { taskWriteSuite } from './helpers/task-write-suite';

// task-write, project-write, company-role and admin-endpoints enforced together.
taskWriteSuite({ taskWrite: 'enforce', projectWrite: 'enforce', companyRole: 'enforce', adminEndpoints: 'enforce' });
