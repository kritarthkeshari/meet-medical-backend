import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import config from '../../config';
import prisma from '../../utils/prisma';
import { blockedReason } from './franchise.service';

export interface FranchiseRequest extends Request {
  franchiseId?: string;
}

/**
 * Guards the franchise portal's protected endpoints. The franchise logs in via
 * /franchise/login and is issued a JWT with purpose "FRANCHISE"; this verifies
 * that token and attaches the franchise id. Failures answer with the legacy
 * `{ Result: false }` envelope the portal frontend expects (401), so the client
 * can send the user back to the franchise login.
 */
export const franchiseAuth = async (req: FranchiseRequest, res: Response, next: NextFunction): Promise<void> => {
  let franchiseId = '';
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) {
      res.status(401).json({ Result: false, message: 'Franchise session required. Please log in again.' });
      return;
    }
    const decoded = jwt.verify(token, config.JWT_SECRET) as { franchiseId?: string; purpose?: string };
    if (decoded?.purpose !== 'FRANCHISE' || !decoded?.franchiseId) {
      res.status(401).json({ Result: false, message: 'Invalid franchise session.' });
      return;
    }
    franchiseId = decoded.franchiseId;
  } catch {
    res.status(401).json({ Result: false, message: 'Franchise session expired. Please log in again.' });
    return;
  }
  // A suspended franchise loses access at once, even with a token it already holds.
  try {
    const f = await prisma.franchise.findUnique({ where: { id: franchiseId }, select: { status: true } });
    const blocked = f ? blockedReason(f.status) : 'Invalid franchise session.';
    if (blocked) {
      res.status(401).json({ Result: false, message: blocked });
      return;
    }
  } catch (e) {
    next(e);
    return;
  }
  req.franchiseId = franchiseId;
  next();
};
