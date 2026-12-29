import { vi } from 'vitest';

// Never read the developer's .env from this test.
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { taskWriteSuite } from './helpers/task-write-suite';

// All four rules in shadow: responses are today's.
taskWriteSuite({ taskWrite: 'shadow', projectWrite: 'shadow', companyRole: 'shadow', adminEndpoints: 'shadow' });
