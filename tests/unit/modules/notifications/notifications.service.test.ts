jest.mock('../../../../src/modules/notifications/chat-notifications',()=>({purgeSeenChatNotifications:jest.fn(),persistUnreadChatNotification:jest.fn(),chatNotificationData:(value:string|null)=>{try{const data=JSON.parse(value??'{}');return data.type==='CHAT_MESSAGE'?data:null;}catch{return null;}}}));
const mockPrisma: any = {
  $transaction: jest.fn(),
  chatMessage: {findFirst:jest.fn()},
  deviceToken: { upsert: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn(), deleteMany: jest.fn() },
  notification: { create: jest.fn(), findMany: jest.fn(), findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn(), deleteMany: jest.fn() },
};

jest.mock('../../../../src/utils/prisma', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../../src/utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), error: jest.fn(), warn: jest.fn() } }));
jest.mock('../../../../src/utils/firebase', () => ({ isFirebaseConfigured: jest.fn(() => true) }));
jest.mock('firebase-admin/messaging', () => ({
  getMessaging: jest.fn(() => ({
    sendEachForMulticast: jest.fn().mockResolvedValue({ successCount: 1, failureCount: 0, responses: [{ success: true }] }),
  })),
}));

import { getMessaging } from 'firebase-admin/messaging';
import { persistUnreadChatNotification } from '../../../../src/modules/notifications/chat-notifications';
import { NotificationsService } from '../../../../src/modules/notifications/notifications.service';

describe('NotificationsService', () => {
  beforeEach(() => jest.clearAllMocks());

  describe('registerDeviceToken', () => {
    it('upserts only this device and leaves other devices registered', async () => {
      mockPrisma.deviceToken.upsert.mockResolvedValue({ token: 'new-device', userId: 'user' });
      await NotificationsService.registerDeviceToken('user', 'new-device', 'android');
      expect(mockPrisma.deviceToken.upsert).toHaveBeenCalledWith({
        where: { token: 'new-device' }, create: { userId: 'user', token: 'new-device', deviceType: 'android' },
        update: { userId: 'user', deviceType: 'android' },
      });
      expect(mockPrisma.deviceToken.deleteMany).not.toHaveBeenCalled();
    });
  });

  describe('removeDeviceToken', () => {
    it('logout removes only this user device and cannot remove another account token', async () => {
      mockPrisma.deviceToken.deleteMany.mockResolvedValue({ count: 1 });
      await NotificationsService.removeDeviceToken('device-one', 'user');
      expect(mockPrisma.deviceToken.deleteMany).toHaveBeenCalledWith({ where: { token: 'device-one', userId: 'user' } });
    });
  });

  describe('sendNotificationToUser', () => {
    it('should save notification to DB', async () => {
      mockPrisma.notification.create.mockResolvedValue({ id: 'n1', userId: 'user-1' });
      mockPrisma.deviceToken.findMany.mockResolvedValue([]);

      const result = await NotificationsService.sendNotificationToUser('user-1', 'Title', 'Body');
      expect(result.id).toBe('n1');
    });
  });

  describe('getUserNotifications', () => {
    it('should return max 50 notifications ordered by date', async () => {
      mockPrisma.notification.findMany.mockResolvedValue([{ id: 'n1' }]);
      const result = await NotificationsService.getUserNotifications('user-1');
      expect(result).toHaveLength(1);
      expect(mockPrisma.notification.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 50, orderBy: { createdAt: 'desc' } })
      );
    });
  });

  describe('custom notification inbox', () => {
    it('persists a service cancellation without registered devices', async () => {
      mockPrisma.deviceToken.findMany.mockResolvedValue([]);
      const data = { type: 'BOOKING_CANCELLED', title: 'Booking cancelled', body: 'Your service booking was cancelled' };
      await NotificationsService.sendCustomNotification('patient-user', data);
      expect(mockPrisma.notification.create).toHaveBeenCalledWith({ data: {
        userId: 'patient-user', title: data.title, body: data.body, data: JSON.stringify(data),
      } });
    });
    it('does not put incoming calls or silent controls in the inbox', async () => {
      mockPrisma.deviceToken.findMany.mockResolvedValue([]);
      await NotificationsService.sendCustomNotification('patient-user', { type: 'INCOMING_CALL', title: 'Incoming call' });
      await NotificationsService.sendCustomNotification('patient-user', { type: 'CALL_ENDED' });
      expect(mockPrisma.notification.create).not.toHaveBeenCalled();
    });
  });

  describe('markAsRead', () => {
    it('should set isRead to true', async () => {
      mockPrisma.notification.findFirst.mockResolvedValue({data:JSON.stringify({type:'BOOKING_REMINDER'})});
      mockPrisma.notification.updateMany.mockResolvedValue({count:1});
      const result = await NotificationsService.markAsRead('n1','user-1');
      expect(result).toEqual({count:1});
      expect(mockPrisma.notification.updateMany).toHaveBeenCalledWith({where:{id:'n1',userId:'user-1'},data:{isRead:true}});
    });
  });
  it.each(['INCOMING_CALL','CALL_ENDED'])('%s reaches background call handling without an OS notification payload',async type=>{
    mockPrisma.deviceToken.findMany.mockResolvedValue([{token:'test-device'}]);
    await NotificationsService.sendCustomNotification('patient-user',{type,bookingId:'booking'});
    const sender=(getMessaging as jest.Mock).mock.results.at(-1)!.value.sendEachForMulticast;
    const message=sender.mock.calls[0][0];
    expect(message.notification).toBeUndefined();expect(message.android.priority).toBe('high');
    expect(message.apns.payload.aps.contentAvailable).toBe(true);
    expect(mockPrisma.notification.create).not.toHaveBeenCalled();
  });

});

it('booking reminder retries replace the same visible notification with default sound',async()=>{
  mockPrisma.deviceToken.findMany.mockResolvedValue([{token:'test-device'}]);
  await NotificationsService.sendCustomNotification('patient',{type:'BOOKING_REMINDER',notificationId:'reminder-id',title:'Upcoming booking',body:'Tomorrow'},'high','21600s',undefined,{persistInbox:false});
  const sender=(getMessaging as jest.Mock).mock.results.at(-1)!.value.sendEachForMulticast;
  const message=sender.mock.calls[0][0];
  expect(message.android.notification).toMatchObject({tag:'reminder-id',sound:'default'});
  expect(message.apns.headers['apns-collapse-id']).toBe('reminder-id');
  expect(message.apns.payload.aps.sound).toBe('default');
});

it('seen live chat does not persist an alert or contact FCM',async()=>{
  (persistUnreadChatNotification as jest.Mock).mockResolvedValue(null);
  await NotificationsService.sendCustomNotification('patient',{type:'CHAT_MESSAGE',roomId:'room',messageId:'seen'});
  expect(mockPrisma.notification.create).not.toHaveBeenCalled();expect(mockPrisma.deviceToken.findMany).not.toHaveBeenCalled();
});
it('marking a chat alert read deletes it with recipient ownership',async()=>{
  mockPrisma.notification.findFirst.mockResolvedValue({data:JSON.stringify({type:'CHAT_MESSAGE',roomId:'room'})});
  mockPrisma.notification.deleteMany.mockResolvedValue({count:1});
  await NotificationsService.markAsRead('chat-alert','patient');
  expect(mockPrisma.notification.deleteMany).toHaveBeenCalledWith({where:{id:'chat-alert',userId:'patient'}});
  expect(mockPrisma.notification.updateMany).not.toHaveBeenCalled();
});
it('a notification belonging to another user cannot be marked read',async()=>{
  mockPrisma.notification.findFirst.mockResolvedValue(null);
  expect(await NotificationsService.markAsRead('other-alert','patient')).toBeNull();
  expect(mockPrisma.notification.deleteMany).not.toHaveBeenCalled();expect(mockPrisma.notification.updateMany).not.toHaveBeenCalled();
});
it('mark all removes chat alerts and retains non-chat read history',async()=>{
  mockPrisma.notification.findMany.mockResolvedValue([{id:'chat',data:JSON.stringify({type:'CHAT_MESSAGE',roomId:'room'})},{id:'booking',data:JSON.stringify({type:'BOOKING_REMINDER'})}]);
  mockPrisma.$transaction.mockImplementation((work:any)=>work(mockPrisma));
  await NotificationsService.markAllAsRead('patient');
  expect(mockPrisma.notification.deleteMany).toHaveBeenCalledWith({where:{userId:'patient',id:{in:['chat']}}});
  expect(mockPrisma.notification.updateMany).toHaveBeenCalledWith({where:{userId:'patient',id:{in:['booking']},isRead:false},data:{isRead:true}});
});


it('bulk deletion is restricted to the recipient and requested IDs', async () => {
  mockPrisma.notification.deleteMany.mockResolvedValue({count: 2});
  await NotificationsService.deleteSelected('patient', ['one', 'two']);
  expect(mockPrisma.notification.deleteMany).toHaveBeenCalledWith({
    where: {userId: 'patient', id: {in: ['one', 'two']}},
  });
});

it('clear all removes the entire recipient inbox without the 50-row listing limit', async () => {
  mockPrisma.notification.deleteMany.mockResolvedValue({count: 80});
  expect(await NotificationsService.clearAll('patient')).toEqual({count: 80});
  expect(mockPrisma.notification.deleteMany).toHaveBeenCalledWith({where: {userId: 'patient'}});
});

it('the inbox retains rich notification images supplied only in the FCM envelope', async () => {
  mockPrisma.deviceToken.findMany.mockResolvedValue([]);
  await NotificationsService.sendCustomNotification('patient', {type: 'ANNOUNCEMENT'}, 'normal', undefined,
    {title: 'An update', body: 'Full text', imageUrl: 'https://example.com/photo.jpg'});
  const saved = mockPrisma.notification.create.mock.calls[0][0].data;
  expect(JSON.parse(saved.data).imageUrl).toBe('https://example.com/photo.jpg');
});
