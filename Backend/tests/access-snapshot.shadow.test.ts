/** PR 11: access snapshot in shadow, the ten other rules off. */
import { vi } from 'vitest';
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));
import { accessSnapshotSuite } from './helpers/access-snapshot-suite';
accessSnapshotSuite({ snapshot: 'shadow' });
