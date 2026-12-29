export interface UserStatisticsData {
    userId: string;
    projects: {
        total: number;
        created: number;
        assigned: number;
    };
    tasks: {
        total: number;
        completed: number;
        inProgress: number;
    };
    timesheet: {
        totalWorkedHours: number;
    };
    attendance: {
        totalRecords: number;
        checkedIn: boolean;
    };
}

export interface UserEffectivePermissionsData {
    userId: string;
    roleName: string;
    baseRolePermissions: string[];
    grantedPermissions: string[];
    revokedPermissions: string[];
    effectivePermissions: string[];
    /**
     * PR 10A: the lists above are the ACCOUNT's (legacy storage, kept). Since PR 9 each
     * organization can hold its own; what applies in each, in that organization's current mode.
     */
    organizations?: Array<{
        companyId: string;
        companyName: string | null;
        memberStatus: string | null;
        isHomeCompany: boolean;
        storage: 'MEMBERSHIP' | 'ACCOUNT';
        source: string;
        grantedPermissions: string[];
        revokedPermissions: string[];
    }>;
}
