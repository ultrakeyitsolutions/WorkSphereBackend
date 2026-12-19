import { buildCatalogSchemas } from '../company-catalog.factory';

const schemas = buildCatalogSchemas('Role');

export const createRoleSchema = schemas.create;
export const updateRoleSchema = schemas.update;
export const setRoleStatusSchema = schemas.status;
export const listRolesQuerySchema = schemas.listQuery;
