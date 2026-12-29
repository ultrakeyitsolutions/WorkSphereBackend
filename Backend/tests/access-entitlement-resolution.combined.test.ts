/** PR 10: rule entitlement-resolution enforced together with all nine other rules. */
import { vi } from 'vitest';

// Never read the developer's .env from this test.
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { entitlementResolutionSuite } from './helpers/entitlement-resolution-suite';

entitlementResolutionSuite({ rule: 'enforce', others: 'enforce' });
