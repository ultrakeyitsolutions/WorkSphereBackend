import { Router } from 'express';
import { ChatController } from './chat.controller';
import { OrgChatController } from './org-chat.controller';
import { authenticate } from '../../middleware/auth.middleware';
import { validateRequest } from '../../middleware/validateRequest';
import {
    createConversationSchema,
    createMessageSchema,
    listMessagesSchema,
} from './chat.validator';
import { requireCompanyFeature } from '../../middleware/feature-toggle.middleware';
import { requireModuleAccess } from '../../middleware/module-access.middleware';

const router = Router();

// All chat routes require authentication, enabled chat feature & member access
router.use(authenticate);
router.use(requireCompanyFeature('enableChat'));
router.use(requireModuleAccess('chat'));

// ── Conversations ─────────────────────────────────────────────────────────────
// POST /api/conversations
router.post(
    '/',
    validateRequest(createConversationSchema),
    ChatController.createConversation
);

// GET /api/conversations
router.get('/', ChatController.getConversations);

// ── Organization chat (direct, groups, departments, teams, projects) ──────────
router.get('/capabilities', OrgChatController.capabilities);
router.get('/all', OrgChatController.list);
router.get('/units', OrgChatController.units);
router.get('/directory', OrgChatController.directory);
router.post('/open', OrgChatController.open);
router.route('/policy').get(OrgChatController.policy).put(OrgChatController.updatePolicy);
router.route('/groups').get(OrgChatController.groups).post(OrgChatController.createGroup);
router.route('/:conversationId').get(OrgChatController.details).patch(OrgChatController.update).delete(OrgChatController.archive);
router.route('/:conversationId/members').get(OrgChatController.members).post(OrgChatController.addMembers);
router.route('/:conversationId/members/:userId').patch(OrgChatController.setRole).delete(OrgChatController.removeMember);
router.get('/:conversationId/history', OrgChatController.history);
router.get('/:conversationId/search', OrgChatController.search);
router.put('/:conversationId/mute', OrgChatController.mute);
router.post('/:conversationId/read', OrgChatController.read);

// GET /api/conversations/:conversationId/messages
router.get(
    '/:conversationId/messages',
    validateRequest(listMessagesSchema),
    ChatController.getMessages
);

// POST /api/conversations/:conversationId/messages
router.post(
    '/:conversationId/messages',
    validateRequest(createMessageSchema),
    ChatController.sendMessage
);

export default router;
