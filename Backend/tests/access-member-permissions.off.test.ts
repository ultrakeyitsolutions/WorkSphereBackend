/** PR 9: rule company-member-permissions in off, the other rules off. */
import { memberPermissionsSuite } from './helpers/member-permissions-suite';

memberPermissionsSuite({ rule: 'off' });
