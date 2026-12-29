/** PR 11: access snapshot enforced together with all ten correction rules enforced. */
import { vi } from 'vitest';
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));
import { accessSnapshotSuite } from './helpers/access-snapshot-suite';
accessSnapshotSuite({ snapshot: 'enforce', others: 'enforce' });
