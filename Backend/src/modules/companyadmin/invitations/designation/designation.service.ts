import { Designation } from './designation.model';
import { createCatalogService, CreateCatalogDto, UpdateCatalogDto } from '../company-catalog.factory';

export type CreateDesignationDto = CreateCatalogDto;
export type UpdateDesignationDto = UpdateCatalogDto;

export const designationCatalog = { model: Designation, refField: 'designationId', label: 'Designation', param: 'designationId' } as const;

/** Company-scoped designations (Teams page → Designations tab). Logic lives in company-catalog.factory. */
export const DesignationService = createCatalogService(designationCatalog);
