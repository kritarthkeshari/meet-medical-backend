import { Prisma } from '@prisma/client';
import prisma from '../../utils/prisma';
import { NotFoundError } from '../../utils/errors';
import { toReply } from './ai.chat.service';

/**
 * Patient chats for the back office (module "ai_assistant"): who asked, what
 * they said about their concern (the insights), and the lead it raised.
 */

const patientSelect = { id: true, name: true, phone: true, email: true } as const;

export async function listAdminConversations(q: {
  search?: string; stage?: string; withLead?: 'true' | 'false'; page: number; limit: number;
}) {
  const where: Prisma.AiConversationWhereInput = {
    ...(q.stage ? { stage: q.stage } : {}),
    ...(q.withLead === 'true' ? { leadId: { not: null } } : q.withLead === 'false' ? { leadId: null } : {}),
    ...(q.search ? {
      OR: [
        { title: { contains: q.search, mode: 'insensitive' } },
        { user: { name: { contains: q.search, mode: 'insensitive' } } },
        { user: { phone: { contains: q.search } } },
        { messages: { some: { role: 'USER', content: { contains: q.search, mode: 'insensitive' } } } },
      ],
    } : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.aiConversation.count({ where }),
    prisma.aiConversation.findMany({
      where,
      orderBy: { lastMessageAt: 'desc' },
      skip: (q.page - 1) * q.limit,
      take: q.limit,
      select: {
        id: true, title: true, stage: true, messageCount: true, lastMessageAt: true, createdAt: true,
        insights: true, leadId: true, user: { select: patientSelect },
      },
    }),
  ]);
  const leadIds = rows.map((r) => r.leadId).filter((id): id is string => !!id);
  const leads = leadIds.length
    ? await prisma.crmLead.findMany({ where: { id: { in: leadIds } }, select: { id: true, status: true, temperature: true, serviceLabel: true } })
    : [];
  const byId = new Map(leads.map((l) => [l.id, l]));
  return {
    total, page: q.page, limit: q.limit,
    items: rows.map((r) => ({ ...r, lead: r.leadId ? byId.get(r.leadId) ?? null : null })),
  };
}

export async function getAdminConversation(id: string) {
  const c = await prisma.aiConversation.findUnique({
    where: { id },
    select: {
      id: true, title: true, stage: true, messageCount: true, lastMessageAt: true, createdAt: true, insights: true, leadId: true,
      user: { select: { ...patientSelect, patientProfile: { select: { gender: true, dob: true } } } },
      messages: {
        orderBy: { createdAt: 'asc' },
        take: 500,
        select: {
          id: true, role: true, content: true, stage: true, suggestions: true, followUps: true, sources: true,
          caution: true, grounded: true, model: true, latencyMs: true, createdAt: true,
        },
      },
    },
  });
  if (!c) throw new NotFoundError('Conversation not found.');
  const lead = c.leadId
    ? await prisma.crmLead.findUnique({ where: { id: c.leadId }, select: { id: true, status: true, temperature: true, serviceLabel: true, assignedTo: { select: { name: true } } } })
    : null;
  return {
    ...c,
    lead,
    messages: c.messages.map((m) => ({
      id: m.id, role: m.role, createdAt: m.createdAt, model: m.model, latencyMs: m.latencyMs,
      ...(m.role === 'ASSISTANT' ? toReply(m) : { reply: m.content }),
    })),
  };
}
