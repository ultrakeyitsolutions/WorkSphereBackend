import { Document, Types } from 'mongoose';

export interface ITeam {
    companyId: Types.ObjectId;
    name: string;
    code?: string;
    description?: string;
    /** Legacy: refers to a Designation, not a Department (ORG 1D). Kept until the department migration. */
    departmentId?: Types.ObjectId | null;
    departmentName?: string | null;
    /** ORG 1D: the dedicated Department this team belongs to. Absent or null: unassigned. */
    organizationDepartmentId?: Types.ObjectId | null;
    leadId?: Types.ObjectId | null; // Primary team manager/lead
    managerIds?: Types.ObjectId[]; // All assigned managers
    memberIds: Types.ObjectId[];
    projectIds: Types.ObjectId[];
    isActive: boolean;
    isArchived: boolean;
    createdBy: Types.ObjectId;
    /** ORG 4 (organization screens). Absent on legacy teams. */
    color?: string | null;
    icon?: string | null;
    sortOrder?: number;
    version?: number;
    leadershipVersion?: number;
    updatedBy?: Types.ObjectId | null;
    createdAt?: Date;
    updatedAt?: Date;
}

export interface ITeamDocument extends ITeam, Document {}

export interface CreateTeamDto {
    name: string;
    code?: string;
    description?: string;
    departmentId?: string;
    departmentName?: string;
    leadId?: string;
    managerIds?: string[];
    memberIds?: string[];
    projectIds?: string[];
}

export interface UpdateTeamDto {
    name?: string;
    code?: string;
    description?: string;
    departmentId?: string;
    departmentName?: string;
    leadId?: string;
    managerIds?: string[];
    memberIds?: string[];
    projectIds?: string[];
    isActive?: boolean;
    isArchived?: boolean;
}
