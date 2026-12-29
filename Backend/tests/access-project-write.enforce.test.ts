import { vi } from 'vitest';

// Never read the developer's .env from this test.
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { projectWriteSuite } from './helpers/project-write-suite';

// project-write enforced on its own.
projectWriteSuite({ projectWrite: 'enforce', companyRole: 'off', adminEndpoints: 'off' });
