import { CompanyRole } from './company-role.model';
import { createCatalogService, CreateCatalogDto, UpdateCatalogDto } from '../company-catalog.factory';

export type CreateRoleDto = CreateCatalogDto;
export type UpdateRoleDto = UpdateCatalogDto;

export const companyRoleCatalog = { model: CompanyRole, refField: 'roleId', label: 'Role', param: 'roleId' } as const;

/** Company-scoped roles (Teams page → Roles tab). Logic lives in company-catalog.factory. */
export const CompanyRoleService = createCatalogService(companyRoleCatalog);
