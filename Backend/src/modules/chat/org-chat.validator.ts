import { z } from 'zod';
import { UNIT_TYPES } from './chat.types';

const id = z.string().regex(/^[a-f\d]{24}$/i, 'Not found');
const name = z.string().trim().min(1, 'Enter a group name').max(80, 'Use at most 80 characters in the name');
const description = z.string().trim().max(500, 'Use at most 500 characters in the description').nullable();
const people = z.array(id).max(1000, 'Too many people at once');
const postingPolicy = z.enum(['EVERYONE', 'MANAGERS']);

export const openSchema = z.object({ type: z.enum([...UNIT_TYPES, 'DIRECT']), id }).strict();
export const createGroupSchema = z.object({
    name, description: description.optional(), imageFileId: id.nullable().optional(), postingPolicy: postingPolicy.optional(),
    memberIds: people.min(1, 'Choose at least one person'),
}).strict();
export const updateConversationSchema = z.object({ name: name.optional(), description: description.optional(), imageFileId: id.nullable().optional(), postingPolicy: postingPolicy.optional() })
    .strict().refine((v) => Object.keys(v).length > 0, 'Nothing to change');
export const addMembersSchema = z.object({ userIds: people.min(1, 'Choose at least one person') }).strict();
export const roleSchema = z.object({ role: z.enum(['ADMIN', 'MEMBER']) }).strict();
export const muteSchema = z.object({ muted: z.boolean() }).strict();
export const unitsQuerySchema = z.object({ type: z.enum(UNIT_TYPES) });
export const directoryQuerySchema = z.object({
    purpose: z.enum(['DIRECT', 'GROUP']).default('DIRECT'), unitType: z.enum(UNIT_TYPES).optional(), unitId: id.optional(), notIn: id.optional(),
}).refine((v) => Boolean(v.unitType) === Boolean(v.unitId), 'Choose a project, department or team');
export const searchQuerySchema = z.object({ q: z.string().trim().min(2, 'Enter at least 2 characters').max(100, 'Use at most 100 characters') });
