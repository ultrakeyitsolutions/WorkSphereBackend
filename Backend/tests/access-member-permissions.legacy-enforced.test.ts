/** PR 9: company-member-permissions off while every earlier rule is enforced (PR 7 guard active). */
import { memberPermissionsSuite } from './helpers/member-permissions-suite';

memberPermissionsSuite({ rule: 'off', member: 'enforce', others: 'enforce' });
