import { vi } from 'vitest';

// Never read the developer's .env from this test.
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { taskWriteSuite } from './helpers/task-write-suite';

// With every rule off: every response is today's.
taskWriteSuite({ taskWrite: 'off', projectWrite: 'off', companyRole: 'off', adminEndpoints: 'off' });
