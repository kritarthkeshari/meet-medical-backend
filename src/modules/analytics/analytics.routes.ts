import { Router } from 'express';
import { AnalyticsController } from './analytics.controller';
import { authenticate, restrictTo } from '../../middleware/auth.middleware';
import { Role } from '@prisma/client';

const router = Router();

// All analytics routes require Admin role
router.use(authenticate, restrictTo(Role.ADMIN));

// Dashboard overview with key metrics
router.get('/dashboard', AnalyticsController.getDashboardOverview);

// Revenue analytics (query: ?days=30)
router.get('/revenue', AnalyticsController.getRevenueAnalytics);

// Service type analytics and completion rates
router.get('/services', AnalyticsController.getServiceAnalytics);

// Staff performance leaderboard (query: ?limit=20)
router.get('/staff-performance', AnalyticsController.getStaffPerformance);

// User registration growth trends (query: ?days=30)
router.get('/user-growth', AnalyticsController.getUserGrowth);

export default router;
