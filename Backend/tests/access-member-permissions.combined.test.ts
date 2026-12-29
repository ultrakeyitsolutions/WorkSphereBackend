/** PR 9: every rule enforced, company-member-permissions included. */
import { memberPermissionsSuite } from './helpers/member-permissions-suite';

memberPermissionsSuite({ rule: 'enforce', member: 'enforce', others: 'enforce' });
