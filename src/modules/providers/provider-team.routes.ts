import { Router } from 'express';
import { ProviderTeamService } from './provider-team.service';

const router = Router();

router.get('/team', async (_req, res, next) => {
  try {
    res.json({ status: 'success', data: await ProviderTeamService.getTeam() });
  } catch (error) {
    next(error);
  }
});

export default router;
