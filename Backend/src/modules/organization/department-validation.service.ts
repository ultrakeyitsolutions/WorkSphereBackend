/**
 * Department validation (ORG 1B / 1F): names, codes, parents and cycles.
 *
 * Hierarchy checks read the company's parent links in ONE query (ids only) and walk them in
 * memory, with a step bound equal to the number of departments: no recursive database queries,
 * and a corrupt cycle already stored cannot loop forever.
 */
import { Types } from 'mongoose';
import { AppError } from '../../utils/AppError';
import { Department } from './department.model';
import { ORGANIZATIONAL_POSITIONS } from './department.types';

const toOid = (id: unknown) => new Types.ObjectId(String(id));
export const isObjectId = (id: unknown): boolean => typeof id === 'string' ? /^[a-f0-9]{24}$/i.test(id) : Types.ObjectId.isValid(String(id ?? ''));

/** Characters a department name may not contain (markup and control characters). */
const FORBIDDEN_NAME = /[<>{}\u0000-\u001f\u007f]/;
const CODE_PATTERN = /^[A-Z0-9][A-Z0-9_-]{1,19}$/;

export interface ParentLink { id: string; parentId: string | null }

export class DepartmentValidationService {
    /** Display form (trimmed, single spaces) and comparison form (also lower-case, NFKC). */
    static normalizeName(input: unknown): { name: string; normalizedName: string } {
        const name = String(input ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
        return { name, normalizedName: name.toLocaleLowerCase('en-US') };
    }

    /** @throws 400 when the name is missing, too short or long, or has forbidden characters */
    static validateName(input: unknown): { name: string; normalizedName: string } {
        const result = this.normalizeName(input);
        if (result.name.length < 2 || result.name.length > 100) throw AppError.badRequest('Department name must be 2 to 100 characters');
        if (FORBIDDEN_NAME.test(result.name)) throw AppError.badRequest('Department name contains characters that are not allowed');
        return result;
    }

    /** Upper-case code, or null when none is given. @throws 400 on an invalid code */
    static validateCode(input: unknown): { code: string | null; normalizedCode: string | null } {
        if (input === undefined || input === null || String(input).trim() === '') return { code: null, normalizedCode: null };
        const code = String(input).normalize('NFKC').trim().toUpperCase();
        if (!CODE_PATTERN.test(code)) throw AppError.badRequest('Department code must be 2 to 20 letters, digits, - or _');
        return { code, normalizedCode: code };
    }

    static isKnownPosition(position: unknown): boolean {
        return (ORGANIZATIONAL_POSITIONS as readonly string[]).includes(String(position || '').toUpperCase());
    }

    /**
     * Departments caught in a parent cycle, from the links alone (pure). A department is in a
     * cycle when following its parents returns to it.
     */
    static findCycles(links: ParentLink[]): Set<string> {
        const parentOf = new Map(links.map((l) => [l.id, l.parentId]));
        const inCycle = new Set<string>();
        const bound = links.length + 1;
        for (const start of parentOf.keys()) {
            let current = parentOf.get(start) ?? null;
            for (let steps = 0; current && steps < bound; steps++) {
                if (current === start) { inCycle.add(start); break; }
                current = parentOf.get(current) ?? null;
            }
        }
        return inCycle;
    }

    /**
     * Would giving `departmentId` the parent `parentId` close a cycle? (pure)
     * True when `departmentId` is `parentId` or one of its ancestors.
     */
    static wouldCreateCycle(links: ParentLink[], departmentId: string | null, parentId: string): boolean {
        if (!departmentId) return false;
        if (departmentId === parentId) return true;
        const parentOf = new Map(links.map((l) => [l.id, l.parentId]));
        let current: string | null = parentId;
        for (let steps = 0; current && steps <= links.length; steps++) {
            if (current === departmentId) return true;
            current = parentOf.get(current) ?? null;
        }
        return false;
    }

    /** The company's parent links (ids only; one query). */
    static async loadParentLinks(companyId: string): Promise<ParentLink[]> {
        const rows = await Department.find({ companyId: toOid(companyId) }).select('_id parentDepartmentId').lean();
        return rows.map((r: any) => ({ id: String(r._id), parentId: r.parentDepartmentId ? String(r.parentDepartmentId) : null }));
    }

    /**
     * Checks a parent for a department being created (`departmentId` null) or moved:
     * exists, same company, not archived, not itself, no cycle.
     * @throws 400 with a plain message on any violation
     */
    static async assertValidParent(companyId: string, departmentId: string | null, parentId: unknown): Promise<Types.ObjectId | null> {
        if (parentId === undefined || parentId === null || parentId === '') return null;
        if (!isObjectId(parentId)) throw AppError.badRequest('Parent department is invalid');
        const parentText = String(parentId);
        if (departmentId && parentText === String(departmentId)) throw AppError.badRequest('A department cannot be its own parent');
        const parent: any = await Department.findOne({ _id: toOid(parentText) }).select('companyId status').lean();
        // Another company's department is reported as not found: its existence is not revealed.
        if (!parent || String(parent.companyId) !== String(companyId)) throw AppError.badRequest('Parent department was not found');
        if (parent.status === 'ARCHIVED') throw AppError.badRequest('An archived department cannot be a parent');
        if (departmentId) {
            const links = await this.loadParentLinks(companyId);
            if (this.wouldCreateCycle(links, String(departmentId), parentText)) {
                throw AppError.badRequest('A department cannot be placed under one of its own subdepartments');
            }
        }
        return toOid(parentText);
    }

    /**
     * No live (not archived) department with the same name under the same parent.
     * @throws 409 when one exists
     */
    static async assertNameAvailable(companyId: string, normalizedName: string, parentId: Types.ObjectId | null, exceptId?: string): Promise<void> {
        const filter: Record<string, unknown> = {
            companyId: toOid(companyId), normalizedName, parentDepartmentId: parentId ?? null, status: { $ne: 'ARCHIVED' },
        };
        if (exceptId) filter._id = { $ne: toOid(exceptId) };
        if (await Department.exists(filter)) throw AppError.conflict('A department with this name already exists here', { code: 'NAME_TAKEN' });
    }

    /** @throws 409 when the company already uses the code (archived departments included). */
    static async assertCodeAvailable(companyId: string, normalizedCode: string | null, exceptId?: string): Promise<void> {
        if (!normalizedCode) return;
        const filter: Record<string, unknown> = { companyId: toOid(companyId), normalizedCode };
        if (exceptId) filter._id = { $ne: toOid(exceptId) };
        if (await Department.exists(filter)) throw AppError.conflict('This department code is already used in your organization', { code: 'CODE_TAKEN' });
    }
}

export default DepartmentValidationService;
