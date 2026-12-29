import { vi } from 'vitest';

// Never read the developer's .env from this test.
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { adminEndpointsSuite } from './helpers/admin-endpoints-suite';

// Both rules observed together: every response must be today's.
adminEndpointsSuite({ adminEndpoints: 'shadow', companyRole: 'shadow' });
