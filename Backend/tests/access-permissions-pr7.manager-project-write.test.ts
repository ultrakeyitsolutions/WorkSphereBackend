import { vi } from 'vitest';

// Never read the developer's .env from this test.
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import { permissionsPr7Suite } from './helpers/permissions-pr7-suite';

// manager-permissions and project-write enforced.
permissionsPr7Suite({ member: 'off', manager: 'enforce', projectWrite: 'enforce' });
