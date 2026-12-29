import { vi } from 'vitest';

// Never read the developer's .env from this test.
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { taskWriteSuite } from './helpers/task-write-suite';

// task-write enforced on its own.
taskWriteSuite({ taskWrite: 'enforce', projectWrite: 'off', companyRole: 'off', adminEndpoints: 'off' });
