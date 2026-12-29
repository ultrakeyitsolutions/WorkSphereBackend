import { vi } from 'vitest';

// Never read the developer's .env from this test.
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { projectWriteSuite } from './helpers/project-write-suite';

// All three rules in shadow: responses are today's.
projectWriteSuite({ projectWrite: 'shadow', companyRole: 'shadow', adminEndpoints: 'shadow' });
