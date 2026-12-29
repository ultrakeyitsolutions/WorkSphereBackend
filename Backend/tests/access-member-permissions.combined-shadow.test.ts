/** PR 9: every rule in shadow, company-member-permissions included. */
import { memberPermissionsSuite } from './helpers/member-permissions-suite';

memberPermissionsSuite({ rule: 'shadow', member: 'shadow', others: 'shadow' });
