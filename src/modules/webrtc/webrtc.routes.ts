import { Router } from 'express';
import { WebRtcController } from './webrtc.controller';
import { authenticate } from '../../middleware/auth.middleware';

const router = Router();

// Authenticated: TURN credentials are a paid resource and must not be public.
router.get('/ice-servers', authenticate, WebRtcController.getIceServers);

export default router;
