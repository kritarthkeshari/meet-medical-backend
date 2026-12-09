import { createHash } from 'crypto';
import { Prisma } from '@prisma/client';
import prisma from '../../utils/prisma';
import { getIO } from '../../config/socket';

export function chatNotificationData(value: string | null): Record<string, string> | null {
  try { const data = JSON.parse(value ?? '{}'); return data?.type === 'CHAT_MESSAGE' ? data : null; } catch { return null; }
}
export async function withChatNotificationLock<T>(roomId: string, work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`docnity:chat-notifications:${roomId}`}))::text`;
    return work(tx);
  });
}
const recipientRoom = (userId: string) => ({ OR: [{patient:{userId}}, {staffProfile:{userId}}] });
export async function persistUnreadChatNotification(userId: string, data: Record<string,string>, title: string, body: string, persist = true): Promise<string | null> {
  if (!data.roomId) return null;
  return withChatNotificationLock(data.roomId, async tx => {
    const message = await tx.chatMessage.findFirst({ where: {
      ...(data.messageId ? {id:data.messageId} : {}), chatRoomId:data.roomId,
      senderId:{not:userId}, isRead:false, isDeleted:false, chatRoom:recipientRoom(userId),
    }, orderBy:{createdAt:'desc'}, select:{id:true} });
    if (!message) return null;
    data.messageId = message.id;
    const digest=createHash('sha256').update(`chat-notification:${userId}:${message.id}`).digest('hex');
    const id=`${digest.slice(0,8)}-${digest.slice(8,12)}-4${digest.slice(13,16)}-a${digest.slice(17,20)}-${digest.slice(20,32)}`;
    data.notificationId=id;
    if (persist) await tx.notification.upsert({where:{id},create:{id,userId,title,body,data:JSON.stringify(data)},update:{}});
    return id;
  });
}

/** Run under the same room lock as notification creation and read receipts. */
export async function deleteReadChatNotifications(tx: Prisma.TransactionClient, userId: string, roomId: string): Promise<string[]> {
  const notifications=await tx.notification.findMany({where:{userId,data:{contains:'CHAT_MESSAGE'}},select:{id:true,data:true,isRead:true}});
  const rows=notifications.map(row=>({...row,payload:chatNotificationData(row.data)})).filter(row=>row.payload?.roomId===roomId);
  if (!rows.length) return [];
  const unread=await tx.chatMessage.findMany({where:{chatRoomId:roomId,senderId:{not:userId},isRead:false,isDeleted:false,chatRoom:recipientRoom(userId)},select:{id:true}});
  const unreadIds=new Set(unread.map(row=>row.id));
  const ids=rows.filter(row=>row.isRead || (row.payload?.messageId ? !unreadIds.has(row.payload.messageId) : unread.length===0)).map(row=>row.id);
  if (ids.length) await tx.notification.deleteMany({where:{userId,id:{in:ids}}});
  return ids;
}

/** Cleans legacy seen chat alerts as well as new per-message alerts, without touching other types. */
export async function purgeSeenChatNotifications(userId: string): Promise<void> {
  const rows=await prisma.notification.findMany({where:{userId,data:{contains:'CHAT_MESSAGE'}},select:{id:true,data:true,isRead:true}});
  const seenIds=rows.filter(row=>row.isRead && chatNotificationData(row.data)).map(row=>row.id);
  if(seenIds.length) await prisma.notification.deleteMany({where:{userId,id:{in:seenIds}}});
  const roomIds=new Set(rows.map(row=>chatNotificationData(row.data)?.roomId).filter((id):id is string=>!!id));
  for (const roomId of roomIds) await withChatNotificationLock(roomId,tx=>deleteReadChatNotifications(tx,userId,roomId));
}
export function emitChatNotificationsCleared(userId: string, roomId: string, notificationIds: string[]): void {
  try { getIO().of('/chat').to(userId).emit('chat_notifications_cleared',{roomId,notificationIds}); } catch { /* offline clients refresh on resume */ }
}
