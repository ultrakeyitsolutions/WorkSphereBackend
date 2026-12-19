import { buildCatalogSchemas } from '../company-catalog.factory';

const schemas = buildCatalogSchemas('Designation');

export const createDesignationSchema = schemas.create;
export const updateDesignationSchema = schemas.update;
export const setDesignationStatusSchema = schemas.status;
export const listDesignationsQuerySchema = schemas.listQuery;
