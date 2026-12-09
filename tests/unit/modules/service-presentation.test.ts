import { readServicePresentation, servicePresentation } from '../../../src/modules/nursing/service-presentation';

describe('Service rating presentation', () => {
  const real = { rating: 2.5, reviewCount: 4 };
  const config = { dummyEnabled: false, dummyAverage: 4.6, dummyCount: 250, overrideEnabled: false, overrideAverage: 4.8 };
  it('defaults to genuine ratings and counts', () => {
    expect(servicePresentation(real)).toMatchObject({ rating: 2.5, reviewCount: 4, ratingSource: 'REAL' });
  });
  it('dummy mode takes priority while preserving genuine aggregates', () => {
    expect(servicePresentation({ ...real, ratingConfig: { ...config, dummyEnabled: true, overrideEnabled: true } }))
      .toEqual({ rating: 4.6, reviewCount: 250, realRating: 2.5, realReviewCount: 4, ratingSource: 'DUMMY' });
  });
  it('override uses the real count; disabling it restores the real average', () => {
    expect(servicePresentation({ ...real, ratingConfig: { ...config, overrideEnabled: true } }))
      .toMatchObject({ rating: 4.8, reviewCount: 4, ratingSource: 'ADMIN_OVERRIDE' });
    expect(servicePresentation({ ...real, ratingConfig: config })).toMatchObject({ rating: 2.5, reviewCount: 4 });
  });
  it('supports an override with no user ratings', () => {
    expect(servicePresentation({ rating: 0, reviewCount: 0, ratingConfig: { ...config, overrideEnabled: true } }))
      .toMatchObject({ rating: 4.8, reviewCount: 0 });
  });
  it('clears ETA and preserves omitted presentation settings on PATCH', () => {
    expect(readServicePresentation({ eta: ' 15–20 min ' })).toEqual({ eta: '15–20 min' });
    expect(readServicePresentation({ eta: '' })).toEqual({ eta: null });
    expect(readServicePresentation({ name: 'Other edit' })).toEqual({});
  });
  it.each([{ dummyAverage: 5.1 }, { dummyAverage: 0 }, { dummyCount: 1.5 }, { dummyCount: -1 },
    { overrideAverage: 6 }, { dummyEnabled: 'true' }, { unknown: true }])('rejects invalid config %j', patch => {
    expect(() => readServicePresentation({ ratingConfig: { ...config, ...patch } })).toThrow();
  });
  it('rejects overly long ETA and invalid config types', () => {
    expect(() => readServicePresentation({ eta: 'x'.repeat(61) })).toThrow();
    expect(() => readServicePresentation({ ratingConfig: null })).toThrow();
  });
});
