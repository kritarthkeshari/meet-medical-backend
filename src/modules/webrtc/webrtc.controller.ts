import { Request, Response } from 'express';
import config from '../../config';
import logger from '../../utils/logger';
import { sendSuccess } from '../../utils/response.util';

/** Public STUN servers. These only discover a peer's public address. */
const STUN_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
];

export class WebRtcController {
  /**
   * ICE servers for the calling clients.
   *
   * STUN alone is not enough for a production call service: when either party
   * is behind carrier-grade or symmetric NAT — the norm on mobile data — no
   * direct candidate pair can be formed and a TURN relay is the only way media
   * flows. Configure TURN_URLS / TURN_USERNAME / TURN_CREDENTIAL.
   */
  static getIceServers(_req: Request, res: Response) {
    const iceServers: Array<Record<string, unknown>> = [...STUN_SERVERS];

    const urls = (config.TURN_URLS ?? '')
      .split(',')
      .map((u) => u.trim())
      .filter(Boolean);

    if (urls.length > 0) {
      iceServers.push({
        urls,
        ...(config.TURN_USERNAME ? { username: config.TURN_USERNAME } : {}),
        ...(config.TURN_CREDENTIAL ? { credential: config.TURN_CREDENTIAL } : {}),
      });
    } else {
      logger.warn(
        'No TURN server configured (TURN_URLS). Calls will fail whenever either party is behind symmetric/CGNAT.'
      );
    }

    sendSuccess(res, 'ICE servers fetched successfully', {
      iceServers,
      // Lets the apps warn during setup rather than after a silent black screen.
      hasRelay: urls.length > 0,
    });
  }
}
