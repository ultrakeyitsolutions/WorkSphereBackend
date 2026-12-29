import { vi } from 'vitest';

// Never read the developer's .env from this test.
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { managerIdentitySuite } from './helpers/manager-identity-suite';

// manager-identity in shadow: today's answers, differences logged.
managerIdentitySuite({ identity: 'shadow' });
