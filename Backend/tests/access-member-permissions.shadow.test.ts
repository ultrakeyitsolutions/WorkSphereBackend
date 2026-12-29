/** PR 9: rule company-member-permissions in shadow, the other rules off. */
import { memberPermissionsSuite } from './helpers/member-permissions-suite';

memberPermissionsSuite({ rule: 'shadow' });
