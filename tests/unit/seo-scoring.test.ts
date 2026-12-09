import {
  countWords,
  extractBodyText,
  scorePage,
  uniquenessRatio,
  ScoreInput,
} from '../../src/modules/website/seo.service';

/**
 * The scorer decides what gets into the sitemap, so these tests are really
 * about one question: does a page that would embarrass the site in search
 * results get blocked before it is published?
 */

/** ~700 words of genuinely varied copy, for a page that should pass. */
function longBody(seed: string): string {
  const sentences = [
    `Our ${seed} team arrives with sterile single-use equipment and a checklist reviewed by a supervising clinician.`,
    `Every visit in ${seed} begins with a short assessment so the nurse understands the patient's history before anything else happens.`,
    `Families in ${seed} often ask how quickly someone can reach them, and the honest answer depends on traffic and the time of day.`,
    `We keep a record of each ${seed} visit in the patient's file so the next clinician is not starting from nothing.`,
    `Payment for ${seed} appointments can be settled after the visit, and a printed receipt is issued on request.`,
    `If a patient in ${seed} needs escalation to a hospital, the attending nurse coordinates transport rather than leaving the family to arrange it.`,
    `Consumables used during a ${seed} visit are disposed of according to biomedical waste rules, never left behind.`,
  ];
  const out: string[] = [];
  while (countWords(out.join(' ')) < 700) {
    out.push(...sentences);
  }
  return out.join(' ');
}

function baseInput(overrides: Partial<ScoreInput> = {}): ScoreInput {
  return {
    title: 'Injection at Home in Andheri',
    slug: 'injection-at-home-in-andheri',
    seoTitle: 'Injection at Home in Andheri | Trusted Home Nursing',
    metaDescription:
      'Book a safe, painless injection at home in Andheri from verified healthcare professionals. Hygienic, affordable and available around the clock.',
    focusKeyword: 'injection at home in andheri',
    h2Titles: ['Safe & Painless Injection at Home', 'Why Choose Us', 'Our Process'],
    mainDescription: longBody('Andheri'),
    faqs: [
      { question: 'Is it safe to take an injection at home?', answer: 'Yes, when given by a trained nurse using sterile equipment.' },
      { question: 'Do you use a new syringe every time?', answer: 'Always. Single-use disposables are opened in front of you.' },
      { question: 'Are your nurses verified?', answer: 'Every nurse is background-checked and registration-verified.' },
    ],
    featuredImageUrl: '/images/injection.jpg',
    featuredImageAlt: 'Nurse administering an injection at a patient home',
    canonicalUrl: 'https://docnity.in/injection-at-home-in-andheri',
    schemaType: 'LocalBusiness',
    ctaLink: '/book-appointment',
    blocks: [
      {
        id: 'b1',
        type: 'CTA',
        enabled: true,
        props: { heading: 'Book a nurse today', href: '/book-appointment' },
      },
    ],
    siblingBodies: [],
    ...overrides,
  };
}

describe('extractBodyText', () => {
  it('counts copy from blocks, FAQs and descriptions alike', () => {
    const text = extractBodyText({
      title: 'T',
      slug: 't',
      shortDescription: 'alpha',
      mainDescription: 'bravo',
      highlights: ['charlie'],
      faqs: [{ question: 'delta', answer: 'echo' }],
      blocks: [{ id: '1', type: 'TEXT', enabled: true, props: { body: 'foxtrot' } }],
    });
    for (const word of ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot']) {
      expect(text).toContain(word);
    }
  });

  it('ignores blocks that are switched off', () => {
    const text = extractBodyText({
      title: 'T',
      slug: 't',
      blocks: [{ id: '1', type: 'TEXT', enabled: false, props: { body: 'hidden-copy' } }],
    });
    expect(text).not.toContain('hidden-copy');
  });

  it('does not count urls and ids as prose', () => {
    // Otherwise a page of links would look like a page of content.
    const text = extractBodyText({
      title: 'T',
      slug: 't',
      blocks: [
        { id: '1', type: 'IMAGE', enabled: true, props: { url: 'https://cdn.example.com/a.jpg', caption: 'realwords' } },
      ],
    });
    expect(text).toContain('realwords');
    expect(text).not.toContain('cdn.example.com');
  });
});

describe('uniquenessRatio', () => {
  it('treats two location pages that differ only by place name as duplicates', () => {
    const andheri = longBody('Andheri');
    const bandra = longBody('Bandra');
    // This is the exact failure mode of bulk-generated location pages.
    expect(uniquenessRatio(andheri, [bandra])).toBeLessThan(0.3);
  });

  it('recognises genuinely different copy', () => {
    const a = 'Our nurses carry sterile kits and follow a documented hygiene protocol on every visit.';
    const b = 'Physiotherapy sessions are planned around the mobility goals the patient sets in the first assessment.';
    expect(uniquenessRatio(a, [b])).toBeGreaterThan(0.9);
  });

  it('is fully unique when there is nothing to compare against', () => {
    expect(uniquenessRatio('anything at all here', [])).toBe(1);
  });

  it('judges against the most similar sibling, not the average', () => {
    const target = longBody('Andheri');
    const unrelated = 'Completely different subject matter about laboratory sample collection logistics.';
    const nearCopy = longBody('Bandra');
    // One near-duplicate is enough to be a problem, however many unrelated
    // pages sit alongside it.
    expect(uniquenessRatio(target, [unrelated, nearCopy])).toBeLessThan(0.3);
  });
});

describe('scorePage', () => {
  it('passes a page with real content and complete metadata', () => {
    const report = scorePage(baseInput());
    expect(report.indexable).toBe(true);
    expect(report.score).toBeGreaterThanOrEqual(70);
    expect(report.wordCount).toBeGreaterThan(600);
  });

  it('blocks indexing for a thin page, however good its metadata is', () => {
    const report = scorePage(baseInput({ mainDescription: 'We do injections at home.', faqs: [], blocks: [] }));
    expect(report.indexable).toBe(false);
    const check = report.checks.find((c) => c.id === 'contentLength');
    expect(check?.state).toBe('FAIL');
    expect(check?.blocksIndexing).toBe(true);
  });

  it('blocks indexing for a near-duplicate of a sibling page', () => {
    // The sibling is built the way bulk generation actually builds one: same
    // template, same FAQs, same headings, one place name swapped. Comparing
    // against the body copy alone would be too generous, because the shared
    // FAQs and headings are themselves part of what makes the set duplicate.
    const sibling = extractBodyText(baseInput({ mainDescription: longBody('Bandra') }));
    const report = scorePage(
      baseInput({ mainDescription: longBody('Andheri'), siblingBodies: [sibling] }),
    );
    expect(report.indexable).toBe(false);
    const check = report.checks.find((c) => c.id === 'uniqueness');
    expect(check?.state).toBe('FAIL');
    expect(check?.detail.toLowerCase()).toContain('doorway');
  });

  it('only warns when the shared part is the template, not the copy', () => {
    // A page whose body is its own but whose FAQs and headings match its
    // siblings is worth flagging, not blocking — the reader still gets
    // something the other pages do not have.
    const report = scorePage(
      baseInput({ mainDescription: longBody('Andheri'), siblingBodies: [longBody('Bandra')] }),
    );
    expect(report.checks.find((c) => c.id === 'uniqueness')?.state).toBe('WARN');
    expect(report.indexable).toBe(true);
  });

  it('lets a rewritten page through where the templated one was blocked', () => {
    const rewritten = Array.from(
      { length: 90 },
      (_, i) => `Paragraph ${i} covers a detail specific to this neighbourhood and its clinics.`,
    ).join(' ');
    const sibling = extractBodyText(baseInput({ mainDescription: longBody('Bandra') }));
    const report = scorePage(
      baseInput({ mainDescription: rewritten, siblingBodies: [sibling] }),
    );
    expect(report.checks.find((c) => c.id === 'uniqueness')?.state).toBe('GOOD');
    expect(report.indexable).toBe(true);
  });

  it('blocks a page with no title or description', () => {
    const report = scorePage(baseInput({ seoTitle: '', metaDescription: '' }));
    expect(report.indexable).toBe(false);
    expect(report.checks.find((c) => c.id === 'seoTitle')?.state).toBe('FAIL');
    expect(report.checks.find((c) => c.id === 'metaDescription')?.state).toBe('FAIL');
  });

  it('warns about a title that will be truncated rather than failing it', () => {
    const report = scorePage(baseInput({ seoTitle: 'x'.repeat(85) }));
    const check = report.checks.find((c) => c.id === 'seoTitle');
    expect(check?.state).toBe('WARN');
    expect(report.indexable).toBe(true);
  });

  it('flags keyword stuffing', () => {
    const stuffed = Array.from({ length: 200 }, () => 'injection at home in andheri').join(' ');
    const report = scorePage(baseInput({ mainDescription: stuffed }));
    expect(report.checks.find((c) => c.id === 'keywordInBody')?.state).toBe('WARN');
  });

  it('fails when the focus keyword is nowhere in the body', () => {
    const report = scorePage(baseInput({ focusKeyword: 'ambulance service in thane' }));
    expect(report.checks.find((c) => c.id === 'keywordInBody')?.state).toBe('FAIL');
  });

  it('reports missing alt text without blocking the page', () => {
    const report = scorePage(baseInput({ featuredImageAlt: '' }));
    expect(report.checks.find((c) => c.id === 'images')?.state).toBe('WARN');
    expect(report.indexable).toBe(true);
  });

  it('scores between 0 and 100 for any input', () => {
    const empty = scorePage({ title: '', slug: '' });
    expect(empty.score).toBeGreaterThanOrEqual(0);
    expect(empty.score).toBeLessThanOrEqual(100);
    expect(empty.indexable).toBe(false);
  });

  it('honours a site-wide word threshold', () => {
    const short = baseInput({ mainDescription: 'Ten words of copy that will never be enough here.' });
    expect(scorePage({ ...short, minIndexableWords: 5 }).checks.find((c) => c.id === 'contentLength')?.state)
      .toBe('GOOD');
    expect(scorePage({ ...short, minIndexableWords: 600 }).checks.find((c) => c.id === 'contentLength')?.state)
      .toBe('FAIL');
  });
});
