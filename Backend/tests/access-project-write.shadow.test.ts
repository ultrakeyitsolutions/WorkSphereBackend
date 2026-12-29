import { vi } from 'vitest';

// Never read the developer's .env from this test.
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { projectWriteSuite } from './helpers/project-write-suite';

// project-write in shadow: responses are today's, differences are logged.
projectWriteSuite({ projectWrite: 'shadow', companyRole: 'off', adminEndpoints: 'off' });
