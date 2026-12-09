import { Role } from '@prisma/client';
const mockState={messages:[] as any[],notifications:[] as any[]};
const mockDb:any={chatMessage:{findFirst:jest.fn(),findMany:jest.fn(),updateMany:jest.fn(),count:jest.fn()},notification:{findMany:jest.fn(),upsert:jest.fn(),deleteMany:jest.fn()},chatRoom:{update:jest.fn()},$queryRaw:jest.fn(),$transaction:jest.fn()};
const mockEmit=jest.fn();
jest.mock('../../src/utils/prisma',()=>({__esModule:true,default:mockDb}));
jest.mock('../../src/utils/logger',()=>({__esModule:true,default:{error:jest.fn()}}));
jest.mock('../../src/config/socket',()=>({getIO:()=>({of:()=>({to:()=>({emit:mockEmit})})})}));
jest.mock('../../src/modules/notifications/notifications.service',()=>({NotificationsService:{sendCustomNotification:jest.fn()}}));
import { persistUnreadChatNotification, purgeSeenChatNotifications } from '../../src/modules/notifications/chat-notifications';
import { markMessagesRead } from '../../src/modules/chat/chat.service';
const payload=(extra:any={})=>({type:'CHAT_MESSAGE',roomId:'room',messageId:'message',...extra});
const notification=(id:string,data:any,extra:any={})=>({id,userId:'patient',data:JSON.stringify(data),isRead:false,...extra});
const read=(ids=['message'],userId='patient')=>markMessagesRead({roomId:'room',userId,role:Role.PATIENT,messageIds:ids,participants:{patientUserId:'patient',staffUserId:'provider'}});
function matchingMessages(where:any){return mockState.messages.filter(m=>(!where.id || (typeof where.id==='string'?m.id===where.id:where.id.in.includes(m.id))) && m.chatRoomId===where.chatRoomId && (where.isRead===undefined || m.isRead===where.isRead) && (where.isDeleted===undefined || !m.isDeleted) && (!where.senderId?.not || m.senderId!==where.senderId.not));}
beforeEach(()=>{
  jest.clearAllMocks();mockState.messages=[{id:'message',chatRoomId:'room',senderId:'provider',isRead:false,isDeleted:false}];mockState.notifications=[];
  let queue=Promise.resolve();
  mockDb.$transaction.mockImplementation((work:any)=>{const running=queue.then(()=>work(mockDb));queue=running.catch(()=>{});return running;});
  mockDb.$queryRaw.mockResolvedValue([]);
  mockDb.chatMessage.findFirst.mockImplementation(async({where}:any)=>matchingMessages(where)[0]??null);
  mockDb.chatMessage.findMany.mockImplementation(async({where}:any)=>matchingMessages(where));
  mockDb.chatMessage.count.mockImplementation(async({where}:any)=>matchingMessages(where).length);
  mockDb.chatMessage.updateMany.mockImplementation(async({where,data}:any)=>{const rows=matchingMessages(where);rows.forEach(m=>Object.assign(m,data));return{count:rows.length};});
  mockDb.notification.findMany.mockImplementation(async({where}:any)=>mockState.notifications.filter(n=>n.userId===where.userId && (!where.data?.contains || n.data.includes(where.data.contains))));
  mockDb.notification.upsert.mockImplementation(async({where,create}:any)=>{let row=mockState.notifications.find(n=>n.id===where.id);if(!row){row={...create,isRead:false};mockState.notifications.push(row);}return row;});
  mockDb.notification.deleteMany.mockImplementation(async({where}:any)=>{const before=mockState.notifications.length;mockState.notifications=mockState.notifications.filter(n=>!(n.userId===where.userId && where.id.in.includes(n.id)));return{count:before-mockState.notifications.length};});
});
test('unread message creates exactly one notification with message identity',async()=>{
  await persistUnreadChatNotification('patient',payload(),'Provider','Hello');await persistUnreadChatNotification('patient',payload(),'Provider','Hello');
  expect(mockState.notifications).toHaveLength(1);expect(JSON.parse(mockState.notifications[0].data).messageId).toBe('message');
  expect(mockDb.$queryRaw.mock.calls[0][0].join('')).toContain('pg_advisory_xact_lock');
});
test.each(['read','deleted','missing','own message'])('%s messages do not create chat alerts',async state=>{
  if(state==='read')mockState.messages[0].isRead=true;if(state==='deleted')mockState.messages[0].isDeleted=true;
  if(state==='missing')mockState.messages=[];if(state==='own message')mockState.messages[0].senderId='patient';
  expect(await persistUnreadChatNotification('patient',payload(),'Provider','Hello')).toBeNull();expect(mockState.notifications).toHaveLength(0);
});
test('acknowledging a message removes its alert but retains chat history',async()=>{
  await persistUnreadChatNotification('patient',payload(),'Provider','Hello');await read();
  expect(mockState.notifications).toEqual([]);expect(mockState.messages).toHaveLength(1);expect(mockState.messages[0].isRead).toBe(true);
  expect(mockEmit).toHaveBeenCalledWith('chat_notifications_cleared',expect.objectContaining({roomId:'room'}));
});
test('read-before-notify race cannot recreate an already seen alert',async()=>{
  await Promise.all([read(),persistUnreadChatNotification('patient',payload(),'Provider','Hello')]);expect(mockState.notifications).toEqual([]);
});
test('notify-before-read race is removed by the read acknowledgement',async()=>{
  await Promise.all([persistUnreadChatNotification('patient',payload(),'Provider','Hello'),read()]);expect(mockState.notifications).toEqual([]);
});
test('partial receipt preserves other unread messages, conversations and recipients',async()=>{
  mockState.messages.push({id:'new',chatRoomId:'room',senderId:'provider',isRead:false});
  mockState.notifications=[notification('old',payload()),notification('new',payload({messageId:'new'})),notification('other-room',payload({roomId:'elsewhere'})),notification('other-user',payload(),{userId:'another'}),notification('booking',{type:'BOOKING_REMINDER'})];
  await read();expect(mockState.notifications.map(n=>n.id)).toEqual(['new','other-room','other-user','booking']);
  expect(mockDb.chatRoom.update).toHaveBeenCalledWith({where:{id:'room'},data:{unreadCountPatient:1}});
});
test('legacy alerts without message ID disappear when that room has no unread messages',async()=>{
  mockState.notifications=[notification('legacy',payload({messageId:undefined}))];await read();expect(mockState.notifications).toEqual([]);
});
test('legacy room alert remains if another message is unread',async()=>{
  mockState.messages.push({id:'new',chatRoomId:'room',senderId:'provider',isRead:false});mockState.notifications=[notification('legacy',payload({messageId:undefined}))];
  await read();expect(mockState.notifications).toHaveLength(1);
});
test('inbox fetch purges previously seen chat alerts and leaves other notification history',async()=>{
  mockState.messages[0].isRead=true;
  mockState.notifications=[notification('seen',payload()),notification('legacy',payload({messageId:undefined})),notification('booking',{type:'BOOKING_REMINDER'},{isRead:true}),notification('broken',{}, {data:'not json'})];
  await purgeSeenChatNotifications('patient');expect(mockState.notifications.map(n=>n.id)).toEqual(['booking','broken']);
});
test('outsider cannot mark messages read or delete alerts',async()=>{
  await expect(read(['message'],'outsider')).rejects.toThrow();expect(mockDb.chatMessage.updateMany).not.toHaveBeenCalled();
});
test('read receipt cannot change sender own messages',async()=>{
  mockState.messages[0].senderId='patient';await read();expect(mockState.messages[0].isRead).toBe(false);
});
