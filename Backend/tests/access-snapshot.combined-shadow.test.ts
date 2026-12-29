/** PR 11: access snapshot in shadow together with all ten correction rules in shadow. */
import { vi } from 'vitest';
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));
import { accessSnapshotSuite } from './helpers/access-snapshot-suite';
accessSnapshotSuite({ snapshot: 'shadow', others: 'shadow' });
