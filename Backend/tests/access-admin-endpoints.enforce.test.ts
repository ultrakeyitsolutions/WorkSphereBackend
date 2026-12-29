import { vi } from 'vitest';

// Never read the developer's .env from this test.
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { adminEndpointsSuite } from './helpers/admin-endpoints-suite';

adminEndpointsSuite({ adminEndpoints: 'enforce', companyRole: 'off' });
