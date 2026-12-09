/**
 * Creates editable drafts for the footer's existing policy links without
 * changing or publishing any existing legal text. Run only after migrations.
 * A legal reviewer must approve the policy copy before publication.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import prisma from '../src/utils/prisma';
import { PageStatus, PageType, RobotsDirective } from '@prisma/client';

/** The website's small markdown subset, ready to edit in the admin page editor. */
function refundPolicyDraft() {
  const policy = JSON.parse(readFileSync(join(__dirname, 'content/cancellation-refund-policy.json'), 'utf8'));
  const body = policy.sections
    .map((section: { title: string; paragraphs: string[] }) =>
      [`## ${section.title}`, ...section.paragraphs].join('\n'))
    .join('\n\n');
  return { mainDescription: body as string, shortDescription: '' };
}

const drafts: { slug: string; title: string; mainDescription?: string; shortDescription?: string }[] = [
  { slug: 'privacy', title: 'Privacy Policy' },
  { slug: 'terms', title: 'Terms & Conditions' },
  { slug: 'refunds', title: 'Cancellation & Refund Policy', ...refundPolicyDraft() },
];

async function main() {
  for (const draft of drafts) {
    const existing = await prisma.customPage.findUnique({
      where: { slug: draft.slug },
      select: { id: true, status: true, mainDescription: true },
    });
    if (existing) {
      // Only an empty, unpublished draft is filled in: admin-written text is never replaced.
      if (draft.mainDescription && existing.status === PageStatus.DRAFT && !existing.mainDescription?.trim()) {
        await prisma.customPage.update({
          where: { id: existing.id },
          data: { title: draft.title, mainDescription: draft.mainDescription, shortDescription: draft.shortDescription },
        });
      }
      continue;
    }
    await prisma.customPage.create({
      data: {
        ...draft,
        type: PageType.INFORMATIONAL,
        status: PageStatus.DRAFT,
        template: 'legal',
        showWhatsApp: false,
        includeInSitemap: false,
        sitemapIntent: false,
        robots: RobotsDirective.NOINDEX_FOLLOW,
        robotsIntent: RobotsDirective.NOINDEX_FOLLOW,
        mainDescription: draft.mainDescription ?? '',
        shortDescription: draft.shortDescription ?? `Add the approved ${draft.title.toLowerCase()} here before publishing.`,
      },
    });
  }
}

main().finally(() => prisma.$disconnect());
