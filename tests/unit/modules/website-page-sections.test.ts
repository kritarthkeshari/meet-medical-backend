// Pure functions only: the module's prisma import is replaced so nothing here
// can reach a database.
jest.mock('../../../src/utils/prisma', () => ({ __esModule: true, default: {}, prisma: {} }));

import {
  mergeSections,
  nextStoredDefaults,
  readSections,
  resolvePageSections,
} from '../../../src/modules/website/website.sections';

/// What Page Defaults holds on the live site, roughly.
const storedDefaults = {
  footerLinks: [{ label: 'Privacy', href: '/privacy' }],
  hero: { showRating: true, ratingValue: '4.9', ratingCountText: '5500', trustText: 'Trusted by 15,000+ families' },
  reviews: { heading: 'Customer Reviews', ratingValue: '4.9' },
  faq: { supportTitle: 'Still Have Questions?' },
  about: { visible: false },
};

describe('custom page sections: page value, else Page Defaults, else nothing', () => {
  it("uses the page's own value when it sets one", () => {
    const s = resolvePageSections(storedDefaults, { hero: { ratingValue: '4.7' }, reviews: { heading: 'What patients say' } });
    expect(s.hero?.ratingValue).toBe('4.7');
    expect(s.reviews?.heading).toBe('What patients say');
  });

  it('fills every field the page leaves out from Page Defaults, section by section', () => {
    const s = resolvePageSections(storedDefaults, { hero: { ratingValue: '4.7' } });
    // Same section, other fields: still the defaults.
    expect(s.hero).toEqual({ showRating: true, ratingValue: '4.7', ratingCountText: '5500', trustText: 'Trusted by 15,000+ families' });
    // Sections the page never touched: the defaults whole.
    expect(s.reviews).toEqual({ heading: 'Customer Reviews', ratingValue: '4.9' });
    expect(s.faq).toEqual({ supportTitle: 'Still Have Questions?' });
    expect(s.about).toEqual({ visible: false });
  });

  it('gives a page with no sections of its own exactly the Page Defaults', () => {
    for (const own of [{}, null, undefined, 'junk']) {
      const s = resolvePageSections(storedDefaults, own);
      expect(s.hero?.ratingValue).toBe('4.9');
      expect(s.reviews?.ratingValue).toBe('4.9');
    }
  });

  it('leaves a field out when neither the page nor Page Defaults sets it', () => {
    const s = resolvePageSections({}, {});
    expect(s).toEqual({});
    const partial = resolvePageSections({ hero: { trustText: 'x' } }, {});
    expect(partial.hero?.ratingValue).toBeUndefined();
    expect(partial.reviews).toBeUndefined();
  });

  it('never lets null on the page hide a default', () => {
    const s = resolvePageSections(storedDefaults, { hero: { ratingValue: null, trustText: null }, reviews: null });
    expect(s.hero?.ratingValue).toBe('4.9');
    expect(s.hero?.trustText).toBe('Trusted by 15,000+ families');
    expect(s.reviews?.heading).toBe('Customer Reviews');
  });

  it("keeps the editor's deliberate Hide ('') and an empty list as the page's own choice", () => {
    const s = resolvePageSections(
      { ...storedDefaults, hero: { ...storedDefaults.hero, badges: [{ label: 'Verified' }] } },
      { hero: { trustText: '', badges: [] } },
    );
    expect(s.hero?.trustText).toBe('');
    expect(s.hero?.badges).toEqual([]);
    expect(s.hero?.ratingValue).toBe('4.9');
  });

  it('drops only the broken field of a stored section, so the rest of its defaults still apply', () => {
    const s = readSections({
      hero: { ratingValue: '4.9', showRating: true, trustText: 'x'.repeat(500), unknownField: 1 },
      notASection: { a: 1 },
    });
    expect(s).toEqual({ hero: { ratingValue: '4.9', showRating: true } });
  });

  it('mergeSections works on already-read sections the same way', () => {
    expect(mergeSections({ cta: { heading: 'Book now', callText: 'Call' } }, { cta: { heading: 'Book today' } })).toEqual({
      cta: { heading: 'Book today', callText: 'Call' },
    });
  });
});

describe('saving Page Defaults', () => {
  it('replaces the stored sections, so a section reset in the editor stops applying', () => {
    const next = nextStoredDefaults(storedDefaults, { hero: { ratingValue: '4.8' } });
    expect(next.hero).toEqual({ ratingValue: '4.8' });
    expect(next).not.toHaveProperty('reviews');
    expect(next).not.toHaveProperty('faq');
  });

  it('keeps what is stored alongside the sections (footer links)', () => {
    expect(nextStoredDefaults(storedDefaults, {}).footerLinks).toEqual(storedDefaults.footerLinks);
    expect(nextStoredDefaults(null, { faq: { heading: 'FAQ' } })).toEqual({ faq: { heading: 'FAQ' } });
  });
});
