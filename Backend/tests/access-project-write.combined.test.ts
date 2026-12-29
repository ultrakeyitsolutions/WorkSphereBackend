import { vi } from 'vitest';

// Never read the developer's .env from this test.
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { projectWriteSuite } from './helpers/project-write-suite';

// project-write, company-role and admin-endpoints enforced together.
projectWriteSuite({ projectWrite: 'enforce', companyRole: 'enforce', adminEndpoints: 'enforce' });
