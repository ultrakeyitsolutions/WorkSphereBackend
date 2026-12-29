import { vi } from 'vitest';
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));
import { permissionFixesSuite, SINGLE_SYSTEM_RULES } from './helpers/permission-fixes-suite';

// One engine decides everything, and the screens use its answer.
permissionFixesSuite(SINGLE_SYSTEM_RULES, 'enforce');
