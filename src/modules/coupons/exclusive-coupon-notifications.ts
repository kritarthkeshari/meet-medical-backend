import { createHash } from 'crypto';
import { Coupon } from '@prisma/client';
import prisma from '../../utils/prisma';
import logger from '../../utils/logger';
import { NotificationsService } from '../notifications/notifications.service';

/** Coupon saving succeeds even if push is unavailable; the personal alert remains in the inbox. */
export async function notifyExclusiveCouponAssigned(coupon: Coupon, previous?: Coupon): Promise<void> {
  if (!coupon.assignedUserId || !coupon.isActive ||
      (coupon.validUntil && coupon.validUntil < new Date()) ||
      (coupon.usageLimit != null && coupon.usedCount >= coupon.usageLimit)) return;
  if (previous?.assignedUserId === coupon.assignedUserId && previous.isActive && previous.code === coupon.code) return;
  try {
    const current = await prisma.coupon.findUnique({where:{id:coupon.id}});
    if (!current || current.assignedUserId !== coupon.assignedUserId || !current.isActive || current.code !== coupon.code) return;
    const user = await prisma.user.findUnique({where:{id:coupon.assignedUserId},select:{role:true,status:true}});
    if (user?.role !== 'PATIENT' || user.status !== 'ACTIVE') return;
    if (coupon.perUserLimit != null && await prisma.couponRedemption.count({where:{couponId:coupon.id,userId:coupon.assignedUserId}}) >= coupon.perUserLimit) return;
    const digest = createHash('sha256').update(`exclusive-coupon:${coupon.id}:${coupon.assignedUserId}:${coupon.code}`).digest('hex');
    const notificationId = `${digest.slice(0,8)}-${digest.slice(8,12)}-4${digest.slice(13,16)}-a${digest.slice(17,20)}-${digest.slice(20,32)}`;
    const title = 'An exclusive coupon just for you';
    const future = coupon.validFrom && coupon.validFrom > new Date();
    const starts = future ? new Intl.DateTimeFormat('en-IN',{timeZone:'Asia/Kolkata',day:'numeric',month:'short',year:'numeric'}).format(coupon.validFrom!) : '';
    const body = future
      ? `Your exclusive code ${coupon.code} starts on ${starts}. Find your offer in My Exclusive Coupons.`
      : `Your exclusive code ${coupon.code} is ready. Tap to open My Exclusive Coupons and view your offer.`;
    const payload = {type:'EXCLUSIVE_COUPON_ASSIGNED',screen:'MY_EXCLUSIVE_COUPONS',couponId:coupon.id,
      couponCode:coupon.code,recipientUserId:coupon.assignedUserId,notificationId,title,body};
    try {
      await prisma.notification.create({data:{id:notificationId,userId:coupon.assignedUserId,title,body,data:JSON.stringify(payload)}});
    } catch (error) {
      if ((error as {code?:string}).code === 'P2002') return; // Already announced to this account.
      throw error;
    }
    await NotificationsService.sendCustomNotification(coupon.assignedUserId,payload,'high','86400s',undefined,{persistInbox:false});
  } catch (error) {
    logger.warn(`[exclusive-coupon] Notification could not complete for coupon ${coupon.id}: ${(error as Error).message}`);
  }
}
