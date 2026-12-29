export interface AuditLogFilters {
    search?: string;
    actorEmail?: string;
    success?: string;
    actorUserId?: string;
    targetUserId?: string;
    companyId?: string;
    action?: string;
    module?: string;
    startDate?: string;
    endDate?: string;
}
