import { vi } from 'vitest';

// Never read the developer's .env from this test.
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { companyRoleSuite } from './helpers/company-role-suite';

companyRoleSuite('enforce');
