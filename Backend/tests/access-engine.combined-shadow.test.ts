import { vi } from 'vitest';

// Never read the developer's .env from this test.
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { accessEngineSuite } from './helpers/access-engine-suite';

// access-engine and all seven earlier rules in shadow.
accessEngineSuite({ engine: 'shadow', others: 'shadow' });
