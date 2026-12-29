import { vi } from 'vitest';

// Never read the developer's .env from this test.
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { accessMatrixSuite } from './helpers/access-matrix-suite';

// Who can do what, with the company-role rule enforce. Explained in docs/ACCESS_CONTROL_BASELINE.md.
accessMatrixSuite('enforce');
