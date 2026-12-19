import { createCatalogController } from '../company-catalog.factory';
import { DesignationService, designationCatalog } from './designation.service';

/** Handlers for /api/v1/company/designations. Logic lives in company-catalog.factory. */
export const DesignationController = createCatalogController(designationCatalog, DesignationService);
