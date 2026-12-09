import { Router } from 'express';

const router = Router();

// Placeholder for whatsapp routes
router.get('/', (req, res) => {
  res.status(200).json({ message: 'WhatsApp routes placeholder' });
});

export default router;
