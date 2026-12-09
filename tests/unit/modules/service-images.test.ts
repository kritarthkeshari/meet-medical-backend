import { readServiceImages } from '../../../src/modules/nursing/service-images';

describe('service galleries', () => {
  it('preserves order, trims references and synchronizes the cover', () => {
    expect(readServiceImages([' one.jpg ', 'two.jpg', 'one.jpg', ''], 'old.jpg'))
      .toEqual({ images: ['one.jpg', 'two.jpg'], iconUrl: 'one.jpg' });
  });
  it('clears the cover when all gallery images are removed', () => {
    expect(readServiceImages([], 'old.jpg')).toEqual({ images: [], iconUrl: null });
  });
  it('accepts legacy single-image clients and leaves unrelated patches alone', () => {
    expect(readServiceImages(undefined, 'old.jpg')).toEqual({ images: ['old.jpg'], iconUrl: 'old.jpg' });
    expect(readServiceImages(undefined, undefined)).toBeUndefined();
  });
  it('rejects malformed galleries', () => {
    expect(() => readServiceImages('image.jpg')).toThrow();
    expect(() => readServiceImages([42])).toThrow();
  });
});
