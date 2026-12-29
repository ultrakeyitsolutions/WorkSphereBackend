/** PR 11: access snapshot off (the default): GET /module-access/me unchanged. */
import { vi } from 'vitest';
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));
import { accessSnapshotSuite } from './helpers/access-snapshot-suite';
accessSnapshotSuite({ snapshot: 'off' });
