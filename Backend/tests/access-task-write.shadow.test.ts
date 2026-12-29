import { vi } from 'vitest';

// Never read the developer's .env from this test.
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { taskWriteSuite } from './helpers/task-write-suite';

// task-write in shadow: responses are today's, differences are logged.
taskWriteSuite({ taskWrite: 'shadow', projectWrite: 'off', companyRole: 'off', adminEndpoints: 'off' });
