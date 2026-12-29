import { vi } from 'vitest';
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));
import { LIVE_RULES, permissionFixesSuite } from './helpers/permission-fixes-suite';

permissionFixesSuite(LIVE_RULES, 'off');
