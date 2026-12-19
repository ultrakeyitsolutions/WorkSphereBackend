import { createCatalogController } from '../company-catalog.factory';
import { CompanyRoleService, companyRoleCatalog } from './company-role.service';

/** Handlers for /api/v1/company/roles. Logic lives in company-catalog.factory. */
export const CompanyRoleController = createCatalogController(companyRoleCatalog, CompanyRoleService);
