import { vi } from 'vitest';

// Never read the developer's .env from this test.
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { permissionsPr7Suite } from './helpers/permissions-pr7-suite';

// Every access rule in shadow together.
permissionsPr7Suite({ member: 'shadow', manager: 'shadow', others: 'shadow' });
