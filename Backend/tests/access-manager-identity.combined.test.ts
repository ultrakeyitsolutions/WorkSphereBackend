import { vi } from 'vitest';

// Never read the developer's .env from this test.
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { managerIdentitySuite } from './helpers/manager-identity-suite';

// Every access rule enforced together.
managerIdentitySuite({ identity: 'enforce', companyRole: 'enforce', adminEndpoints: 'enforce', projectWrite: 'enforce', taskWrite: 'enforce' });
