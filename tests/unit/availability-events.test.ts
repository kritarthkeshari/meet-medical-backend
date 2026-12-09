import {
  AVAILABILITY_EVENT,
  AVAILABILITY_NAMESPACE,
  availabilityVersion,
  initializeAvailabilityNamespace,
  publishAvailabilityChange,
} from '../../src/modules/scheduling/availability-events';

describe('live availability', () => {
  test('broadcasts on the public namespace with a rising version', () => {
    const emit = jest.fn();
    const on = jest.fn();
    const of = jest.fn(() => ({ emit, on }));
    initializeAvailabilityNamespace({ of } as any);
    expect(of).toHaveBeenCalledWith(AVAILABILITY_NAMESPACE);

    const before = availabilityVersion();
    publishAvailabilityChange({ kind: 'locks', scope: 'ALL', fromDate: '2026-11-20', toDate: '2026-11-20' });
    publishAvailabilityChange({ kind: 'shifts', nursingServiceIds: ['s1'] });

    expect(emit).toHaveBeenCalledTimes(2);
    const [event, first] = emit.mock.calls[0];
    const [, second] = emit.mock.calls[1];
    expect(event).toBe(AVAILABILITY_EVENT);
    expect(first).toMatchObject({ kind: 'locks', scope: 'ALL', fromDate: '2026-11-20' });
    expect(first.version).toBeGreaterThan(before);
    expect(second.version).toBeGreaterThan(first.version);
  });

  test('a socket failure never breaks the admin request', () => {
    const of = jest.fn()
      .mockReturnValueOnce({ on: jest.fn() })
      .mockImplementation(() => { throw new Error('down'); });
    initializeAvailabilityNamespace({ of } as any);
    expect(() => publishAvailabilityChange({ kind: 'service', nursingServiceIds: ['s1'] })).not.toThrow();
  });
});
