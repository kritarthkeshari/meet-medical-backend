import Razorpay from 'razorpay';
import config from '../config';
import logger from './logger';

let razorpay: any = null;

if (config.RAZORPAY_KEY_ID && config.RAZORPAY_KEY_SECRET) {
  try {
    razorpay = new Razorpay({
      key_id: config.RAZORPAY_KEY_ID,
      key_secret: config.RAZORPAY_KEY_SECRET,
    });
    // Bound SDK reads too, so an unavailable gateway cannot stall the worker.
    razorpay.api.rq.defaults.timeout = 30_000;
    logger.info('Razorpay client initialized successfully.');
  } catch (error) {
    logger.error(`Failed to initialize Razorpay client: ${(error as Error).message}`);
    throw error;
  }
} else {
  logger.warn('Razorpay credentials missing. Online checkout will be unavailable until configured.');
}

export { razorpay };
export default razorpay;
