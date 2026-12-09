const mockDb:any={couponRedemption:{count:jest.fn()},coupon:{findUnique:jest.fn(),create:jest.fn(),update:jest.fn()},user:{findUnique:jest.fn()},notification:{create:jest.fn()}};
const mockPush=jest.fn();
jest.mock('../../src/utils/prisma',()=>({__esModule:true,default:mockDb}));
jest.mock('../../src/utils/logger',()=>({__esModule:true,default:{warn:jest.fn()}}));
jest.mock('../../src/modules/notifications/notifications.service',()=>({NotificationsService:{sendCustomNotification:mockPush}}));
import {notifyExclusiveCouponAssigned} from '../../src/modules/coupons/exclusive-coupon-notifications';
import {CouponsService} from '../../src/modules/coupons/coupons.service';
const owner='11111111-1111-4111-8111-111111111111';
const coupon:any={id:'offer',code:'ONLYYOU20',assignedUserId:owner,title:'Your offer',description:'Your personal offer',imageUrl:null,discountType:'PERCENTAGE',discountValue:20,maxDiscount:null,minOrderValue:0,features:[],serviceTypes:[],badgeColor:null,validFrom:null,validUntil:null,usageLimit:null,perUserLimit:1,usedCount:0,isActive:true,createdAt:new Date(),updatedAt:new Date()};
beforeEach(()=>{jest.resetAllMocks();mockDb.couponRedemption.count.mockResolvedValue(0);mockDb.coupon.findUnique.mockResolvedValue({...coupon});mockDb.user.findUnique.mockResolvedValue({role:'PATIENT',status:'ACTIVE'});mockDb.notification.create.mockResolvedValue({id:'notice'});mockPush.mockResolvedValue({successCount:1,failureCount:0});});
test('private offer creates one owner-only inbox alert and push including code and destination',async()=>{
  await notifyExclusiveCouponAssigned(coupon);
  const notice=mockDb.notification.create.mock.calls[0][0].data;
  expect(notice.userId).toBe(owner);expect(notice.body).toContain('ONLYYOU20');
  expect(JSON.parse(notice.data)).toMatchObject({type:'EXCLUSIVE_COUPON_ASSIGNED',screen:'MY_EXCLUSIVE_COUPONS',recipientUserId:owner,couponCode:'ONLYYOU20',couponId:'offer'});
  expect(mockPush).toHaveBeenCalledWith(owner,expect.objectContaining({couponCode:'ONLYYOU20'}),'high','86400s',undefined,{persistInbox:false});
});
test.each([{assignedUserId:null},{isActive:false},{validUntil:new Date('2020-01-01')},{usageLimit:1,usedCount:1}])('ineligible/public coupon does not send private alerts: %j',async changes=>{
  await notifyExclusiveCouponAssigned({...coupon,...changes});expect(mockDb.notification.create).not.toHaveBeenCalled();expect(mockPush).not.toHaveBeenCalled();
});
test('ordinary edits do not resend the same personal offer',async()=>{await notifyExclusiveCouponAssigned({...coupon,title:'New title'},coupon);expect(mockPush).not.toHaveBeenCalled();});
test('new assignment sends only to new owner',async()=>{
  await notifyExclusiveCouponAssigned(coupon,{...coupon,assignedUserId:'old-owner'});expect(mockPush.mock.calls[0][0]).toBe(owner);
});
test('activating an assigned coupon triggers the alert',async()=>{await notifyExclusiveCouponAssigned(coupon,{...coupon,isActive:false});expect(mockPush).toHaveBeenCalledTimes(1);});
test('unchanged inactive assignment remains silent until activated',async()=>{await notifyExclusiveCouponAssigned({...coupon,isActive:false},{...coupon,isActive:false});expect(mockPush).not.toHaveBeenCalled();});
test('concurrent reassignment skips obsolete recipient',async()=>{mockDb.coupon.findUnique.mockResolvedValue({...coupon,assignedUserId:'another-owner'});await notifyExclusiveCouponAssigned(coupon);expect(mockPush).not.toHaveBeenCalled();});
test.each([{role:'STAFF',status:'ACTIVE'},{role:'PATIENT',status:'SUSPENDED'},null])('does not notify invalid/inactive recipient %j',async user=>{mockDb.user.findUnique.mockResolvedValue(user);await notifyExclusiveCouponAssigned(coupon);expect(mockPush).not.toHaveBeenCalled();});
test('duplicate unique alert does not push twice',async()=>{mockDb.notification.create.mockRejectedValue({code:'P2002'});await expect(notifyExclusiveCouponAssigned(coupon)).resolves.toBeUndefined();expect(mockPush).not.toHaveBeenCalled();});
test('push failure retains saved inbox alert and does not fail coupon saving',async()=>{mockPush.mockRejectedValue(new Error('FCM offline'));await expect(notifyExclusiveCouponAssigned(coupon)).resolves.toBeUndefined();expect(mockDb.notification.create).toHaveBeenCalledTimes(1);});
test('future offer message includes code and start date',async()=>{const future={...coupon,validFrom:new Date(Date.now()+86400000)};mockDb.coupon.findUnique.mockResolvedValue(future);await notifyExclusiveCouponAssigned(future);expect(mockDb.notification.create.mock.calls[0][0].data.body).toContain('ONLYYOU20 starts on');});
test('admin create triggers notification only after coupon exists',async()=>{mockDb.coupon.create.mockResolvedValue(coupon);const result=await CouponsService.create(coupon);expect(result).toBe(coupon);expect(mockDb.coupon.create.mock.invocationCallOrder[0]).toBeLessThan(mockDb.notification.create.mock.invocationCallOrder[0]);});
test('admin reassignment triggers owner alert after update',async()=>{mockDb.coupon.findUnique.mockResolvedValueOnce({...coupon,assignedUserId:null}).mockResolvedValue(coupon);mockDb.coupon.update.mockResolvedValue(coupon);await CouponsService.update('offer',{assignedUserId:owner});expect(mockPush).toHaveBeenCalledTimes(1);});
test('failed admin save never sends a notification',async()=>{mockDb.coupon.create.mockRejectedValue(new Error('DB failed'));await expect(CouponsService.create(coupon)).rejects.toThrow('DB failed');expect(mockPush).not.toHaveBeenCalled();});

test('exhausted per-user limit does not announce an unusable offer',async()=>{mockDb.couponRedemption.count.mockResolvedValue(1);await notifyExclusiveCouponAssigned(coupon);expect(mockPush).not.toHaveBeenCalled();});
