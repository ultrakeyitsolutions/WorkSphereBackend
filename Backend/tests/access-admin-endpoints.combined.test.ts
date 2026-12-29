import { vi } from 'vitest';

// Never read the developer's .env from this test.
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { adminEndpointsSuite } from './helpers/admin-endpoints-suite';

// Both rules enforced together: the company role decides the session, admin-endpoints the endpoints.
adminEndpointsSuite({ adminEndpoints: 'enforce', companyRole: 'enforce' });
