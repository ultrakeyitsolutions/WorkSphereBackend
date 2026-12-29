import { vi } from 'vitest';

// Never read the developer's .env from this test.
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { projectWriteSuite } from './helpers/project-write-suite';

// With every rule off: every response is today's.
projectWriteSuite({ projectWrite: 'off', companyRole: 'off', adminEndpoints: 'off' });
