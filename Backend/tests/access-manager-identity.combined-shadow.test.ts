import { vi } from 'vitest';

// Never read the developer's .env from this test.
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { managerIdentitySuite } from './helpers/manager-identity-suite';

// Every access rule in shadow together.
managerIdentitySuite({ identity: 'shadow', companyRole: 'shadow', adminEndpoints: 'shadow', projectWrite: 'shadow', taskWrite: 'shadow' });
