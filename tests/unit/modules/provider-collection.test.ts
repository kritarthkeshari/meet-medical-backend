const copy = (value: any) => value == null ? value : JSON.parse(JSON.stringify(value));
let bookings: Record<string, any>, invoice: any, ledger: any[], balance: number, tail: Promise<any>;
let failDebit = false;
const db: any = {
  $executeRaw: jest.fn().mockResolvedValue(1), $queryRaw: jest.fn().mockResolvedValue([]),
  staffProfile: { findUnique: jest.fn(async () => ({ id: 'provider' })),
    update: jest.fn(async ({ data }: any) => { if (failDebit) throw new Error('wallet unavailable'); balance -= Number(data.walletBalance.decrement); }) },
  vendorProfile: { findUnique: jest.fn(async () => ({ id: 'provider' })),
    update: jest.fn(async ({ data }: any) => { balance -= Number(data.walletBalance.decrement); }) },
  doctorProfile: { findUnique: jest.fn(async () => ({ staffProfileId: 'provider' })) },
  providerCollection: {
    findUnique: jest.fn(async () => copy(invoice)), findUniqueOrThrow: jest.fn(async () => copy(invoice)),
    upsert: jest.fn(async ({ create, update }: any) => {
      invoice = invoice ? { ...invoice, ...update } : { id: 'invoice-1', ...create };
      return copy(invoice);
    }),
    update: jest.fn(async ({ data }: any) => { invoice = { ...invoice, ...data }; return copy(invoice); }),
  },
  walletTransaction: { create: jest.fn(async ({ data }: any) => {
    if (ledger.some(row => row.reference === data.reference)) throw new Error('duplicate ledger reference');
    ledger.push(data); return data;
  }) },
  bookingPaymentSplit: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
};
for (const name of ['serviceBooking', 'nursingRequest', 'doctorBooking', 'labTestBooking', 'pharmacyOrder']) {
  db[name] = { findUnique: jest.fn(async () => copy(bookings[name])),
    update: jest.fn(async ({ data }: any) => { Object.assign(bookings[name], data); return copy(bookings[name]); }),
    updateMany: jest.fn(async ({ data }: any) => { if (bookings[name]) Object.assign(bookings[name], data); return { count: 1 }; }),
  };
}
db.$transaction = jest.fn((work: any) => {
  const result = tail.then(async () => {
    const before = { bookings: copy(bookings), invoice: copy(invoice), ledger: copy(ledger), balance };
    try { return await work(db); } catch (e) { ({ bookings, invoice, ledger, balance } = before); throw e; }
  });
  tail = result.catch(() => {}); return result;
});
const gateway = { qrCode: { create: jest.fn(), fetchAllPayments: jest.fn(), close: jest.fn() }, payments: { fetch: jest.fn() } };
jest.mock('../../../src/utils/prisma', () => ({ __esModule: true, default: db }));
jest.mock('../../../src/utils/razorpay', () => ({ razorpay: gateway }));
import { ProviderCollectionService as service, bookingDue, collectionItems } from '../../../src/modules/payments/provider-collection.service';
import { describeWalletEntry } from '../../../src/modules/wallet/wallet-entry';

const extras = [{ name: 'Dressing material', price: 75, quantity: 2 }];
const fixture = (paid = true) => ({ id: 'visit', staffId: 'provider', nurseId: 'provider', doctorId: 'doctor', vendorId: 'provider',
  status: 'IN_PROGRESS', amount: 1200, totalAmount: 1200, estimatedPrice: 1200, isPaid: paid,
  paymentStatus: paid ? 'PAID' : 'UNPAID', paymentMethod: paid ? 'ONLINE' : 'COD', walletAmount: 0 });
beforeEach(() => {
  jest.clearAllMocks(); bookings = { serviceBooking: fixture() }; invoice = null; ledger = []; balance = 1000; tail = Promise.resolve(); failDebit = false;
  gateway.qrCode.create.mockResolvedValue({ id: 'qr_1', image_url: 'https://example.test/qr.png', payment_amount: 15000, close_by: Math.floor(Date.now()/1000) + 1800 });
  gateway.qrCode.fetchAllPayments.mockResolvedValue({ items: [] });
});

test.each(['SERVICE', 'NURSING', 'DOCTOR', 'LAB', 'PHARMACY'])('%s prepaid bookings require no second collection', async kind => {
  const names: any = { SERVICE: 'serviceBooking', NURSING: 'nursingRequest', DOCTOR: 'doctorBooking', LAB: 'labTestBooking', PHARMACY: 'pharmacyOrder' };
  bookings = { [names[kind]]: fixture() };
  const result = await service.prepare('user', kind, 'visit', []);
  expect(result).toMatchObject({ paymentStatus: 'PAID', amount: 0, baseDue: 0, extraAmount: 0 });
  expect(gateway.qrCode.create).not.toHaveBeenCalled(); expect(ledger).toHaveLength(0);
});
test('prepaid booking plus quantity-based extras creates QR only for the extra amount', async () => {
  expect(await service.prepare('user', 'CARE', 'visit', extras)).toMatchObject({ amount: 150, baseDue: 0, extraAmount: 150 });
  await service.createQr('user', 'CARE', 'visit');
  expect(gateway.qrCode.create).toHaveBeenCalledWith(expect.objectContaining({ payment_amount: 15000, fixed_amount: true, usage: 'single_use', type: 'upi_qr' }));
  expect(bookings.serviceBooking.paymentMethod).toBe('ONLINE');
});
test('wallet part-payment only leaves the unpaid base plus new extras', async () => {
  bookings.serviceBooking = { ...fixture(false), walletAmount: 400 };
  expect(await service.prepare('user', 'CARE', 'visit', extras)).toMatchObject({ baseDue: 800, extraAmount: 150, amount: 950 });
});
test('cash extras debit exactly once under concurrent confirmations and preserve prepaid method', async () => {
  await service.prepare('user', 'CARE', 'visit', extras);
  const results = await Promise.all([service.cash('user', 'CARE', 'visit', 'invoice-1'), service.cash('user', 'CARE', 'visit', 'invoice-1')]);
  expect(results.every(result => result.paymentStatus === 'PAID')).toBe(true);
  expect(balance).toBe(850); expect(ledger).toHaveLength(1);
  expect(bookings.serviceBooking.paymentMethod).toBe('ONLINE');
  expect(describeWalletEntry(ledger[0])).toMatchObject({ direction: 'debit', isPenalty: false, title: 'Cash collected for extra medical items' });
  expect(db.$executeRaw).toHaveBeenCalled(); expect(db.$queryRaw).toHaveBeenCalled();
});
test.each(['NURSING', 'DOCTOR', 'LAB', 'PHARMACY'])('%s cash extras debit the assigned provider wallet without changing prepaid booking payment', async kind => {
  const names: any = { NURSING: 'nursingRequest', DOCTOR: 'doctorBooking', LAB: 'labTestBooking', PHARMACY: 'pharmacyOrder' };
  bookings = { [names[kind]]: fixture() };
  await service.prepare('user', kind, 'visit', extras);
  await service.cash('user', kind, 'visit', 'invoice-1');
  expect(balance).toBe(850); expect(ledger).toHaveLength(1);
  expect(ledger[0][kind === 'LAB' || kind === 'PHARMACY' ? 'vendorProfileId' : 'staffProfileId']).toBe('provider');
  expect(bookings[names[kind]].paymentMethod).toBe('ONLINE');
});
test('a signed QR webhook reconciles the same invoice without a provider polling', async () => {
  await service.prepare('user', 'CARE', 'visit', extras); await service.createQr('user', 'CARE', 'visit');
  gateway.qrCode.fetchAllPayments.mockResolvedValue({ items: [{ id: 'pay_webhook', status: 'captured', currency: 'INR', amount: 15000 }] });
  gateway.payments.fetch.mockResolvedValue({ id: 'pay_webhook', status: 'captured', currency: 'INR', amount: 15000 });
  expect(await service.handleQrWebhook('qr_1')).toBe(true);
  expect(invoice.status).toBe('PAID'); expect(ledger).toHaveLength(0);
});
test('wallet failure rolls back the ledger and collection; retry does not double-debit', async () => {
  await service.prepare('user', 'CARE', 'visit', extras); failDebit = true;
  await expect(service.cash('user', 'CARE', 'visit', 'invoice-1')).rejects.toThrow('wallet unavailable');
  expect(balance).toBe(1000); expect(ledger).toHaveLength(0); expect(invoice.status).toBe('PENDING');
  failDebit = false; await service.cash('user', 'CARE', 'visit', 'invoice-1'); expect(balance).toBe(850);
});
test('cash confirmation cannot debit a different amount or item list than the provider approved', async () => {
  await service.prepare('user', 'CARE', 'visit', extras);
  await expect(service.cash('user', 'CARE', 'visit', 'invoice-1', 200, invoice.itemsHash)).rejects.toThrow('amount changed');
  await expect(service.cash('user', 'CARE', 'visit', 'invoice-1', 150, 'stale-hash')).rejects.toThrow('items changed');
  expect(balance).toBe(1000); expect(ledger).toHaveLength(0);
  await service.cash('user', 'CARE', 'visit', 'invoice-1', 150, invoice.itemsHash);
  expect(balance).toBe(850);
});
test('online collection cannot be marked paid without a captured matching Razorpay payment', async () => {
  await service.prepare('user', 'CARE', 'visit', extras); await service.createQr('user', 'CARE', 'visit');
  expect((await service.verify('user', 'CARE', 'visit')).paymentStatus).toBe('PENDING');
  gateway.qrCode.fetchAllPayments.mockResolvedValue({ items: [{ id: 'pay_1', status: 'captured', currency: 'INR', amount: 14900 }] });
  await expect(service.verify('user', 'CARE', 'visit')).rejects.toThrow('does not match');
  gateway.qrCode.fetchAllPayments.mockResolvedValue({ items: [{ id: 'pay_1', status: 'captured', currency: 'INR', amount: 15000 }] });
  gateway.payments.fetch.mockResolvedValue({ id: 'pay_1', status: 'authorized', currency: 'INR', amount: 15000 });
  await expect(service.verify('user', 'CARE', 'visit')).rejects.toThrow('not been captured');
  gateway.payments.fetch.mockResolvedValue({ id: 'pay_1', status: 'captured', currency: 'INR', amount: 15000, amount_refunded: 0 });
  expect((await service.verify('user', 'CARE', 'visit')).paymentStatus).toBe('PAID');
  await service.cash('user', 'CARE', 'visit', 'invoice-1');
  expect(balance).toBe(1000); expect(ledger).toHaveLength(0);
});
test('an issued QR cannot be switched to cash or have its amount changed', async () => {
  await service.prepare('user', 'CARE', 'visit', extras); await service.createQr('user', 'CARE', 'visit');
  await expect(service.cash('user', 'CARE', 'visit', 'invoice-1')).rejects.toThrow('already been issued');
  await expect(service.prepare('user', 'CARE', 'visit', [{ name: 'Changed', price: 1 }])).rejects.toThrow('cannot be changed');
  expect((await service.prepare('user', 'CARE', 'visit', [])).extraAmount).toBe(150);
  expect(ledger).toHaveLength(0);
});
test('switching an issued QR to cash closes the QR and settles one consistent cash payment', async () => {
  await service.prepare('user', 'CARE', 'visit', extras); await service.createQr('user', 'CARE', 'visit');
  await expect(service.cash('user', 'CARE', 'visit', 'invoice-1', 150, invoice.itemsHash)).rejects.toThrow('already been issued');
  const result = await service.cash('user', 'CARE', 'visit', 'invoice-1', 150, invoice.itemsHash, true);
  expect(gateway.qrCode.close).toHaveBeenCalledWith('qr_1');
  expect(result).toMatchObject({ paymentStatus: 'PAID', method: 'CASH', qrImageUrl: null, cashWalletDeduction: 150 });
  expect(ledger).toHaveLength(1); expect(balance).toBe(850);
  expect(bookings.serviceBooking.paymentMethod).toBe('ONLINE');
});
test('switching to cash settles online instead when the QR was already paid, and waits on an in-flight payment', async () => {
  await service.prepare('user', 'CARE', 'visit', extras); await service.createQr('user', 'CARE', 'visit');
  gateway.qrCode.fetchAllPayments.mockResolvedValueOnce({ items: [] }).mockResolvedValueOnce({ items: [] })
    .mockResolvedValueOnce({ items: [{ id: 'pay_x', status: 'authorized', currency: 'INR', amount: 15000 }] });
  await expect(service.cash('user', 'CARE', 'visit', 'invoice-1', 150, invoice.itemsHash, true)).rejects.toThrow('still being processed');
  expect(invoice.status).toBe('PENDING');
  gateway.qrCode.fetchAllPayments.mockResolvedValue({ items: [{ id: 'pay_1', status: 'captured', currency: 'INR', amount: 15000 }] });
  gateway.payments.fetch.mockResolvedValue({ id: 'pay_1', status: 'captured', currency: 'INR', amount: 15000 });
  const result = await service.cash('user', 'CARE', 'visit', 'invoice-1', 150, invoice.itemsHash, true);
  expect(result).toMatchObject({ paymentStatus: 'PAID', method: 'ONLINE' }); expect(ledger).toHaveLength(0);
});
test('unassigned providers, cancelled bookings, stale cash confirmations and original checkout races cannot collect', async () => {
  bookings.serviceBooking.staffId = 'other';
  await expect(service.prepare('user', 'CARE', 'visit', [])).rejects.toThrow('not assigned');
  bookings.serviceBooking = { ...fixture(), status: 'CANCELLED' };
  await expect(service.prepare('user', 'CARE', 'visit', [])).rejects.toThrow('closed');
  bookings.serviceBooking = fixture(false); await service.prepare('user', 'CARE', 'visit', []);
  await expect(service.cash('user', 'CARE', 'visit', 'stale')).rejects.toThrow('changed');
  bookings.serviceBooking.isPaid = true;
  await expect(service.cash('user', 'CARE', 'visit', 'invoice-1')).rejects.toThrow('changed');
  bookings.serviceBooking = { ...fixture(false), razorpayOrderId: 'order_existing' };
  await expect(service.prepare('user', 'CARE', 'visit', [])).rejects.toThrow('in progress');
});
test('unknown legacy vendor payments and malformed extra amounts never become collectible automatically', () => {
  expect(() => bookingDue({ amount: 100 })).toThrow('history is unavailable');
  expect(() => bookingDue({ amount: 100, isPaid: true, paymentStatus: 'REFUNDED' })).toThrow('refunded');
  for (const item of [{ name: '', price: 2 }, { name: 'x', price: -1 }, { name: 'x', price: NaN }, { name: 'x', price: true }, { name: 'x', price: 5, quantity: 0 }]) {
    expect(() => collectionItems([item])).toThrow();
  }
});
test('failed payment shares must be reconciled instead of silently treated as paid', () => {
  expect(() => bookingDue(fixture(false), [{ status: 'FAILED', amount: 1200 }])).toThrow('reconciliation');
});
test('outstanding invoice blocks visit closure even if original booking was prepaid', async () => {
  await service.prepare('user', 'CARE', 'visit', extras);
  await expect(service.assertSettled('SERVICE', 'visit')).rejects.toThrow('outstanding');
  await service.cash('user', 'CARE', 'visit', 'invoice-1');
  await expect(service.assertSettled('SERVICE', 'visit')).resolves.toBeUndefined();
});
test('cancellation after the quote prevents both QR creation and a cash wallet debit', async () => {
  await service.prepare('user', 'CARE', 'visit', extras);
  bookings.serviceBooking.status = 'CANCELLED';
  await expect(service.createQr('user', 'CARE', 'visit')).rejects.toThrow('closed');
  await expect(service.cash('user', 'CARE', 'visit', 'invoice-1', 150, invoice.itemsHash)).rejects.toThrow('closed');
  expect(ledger).toHaveLength(0); expect(balance).toBe(1000);
});
test('doctor and generic routes share one invoice and cannot bypass an outstanding extras balance', async () => {
  bookings.doctorBooking = fixture();
  const quote = await service.prepare('user', 'CARE', 'visit', extras);
  await expect(service.assertSettled('DOCTOR', 'visit')).rejects.toThrow('outstanding');
  const doctorQuote = await service.prepare('user', 'DOCTOR', 'visit', extras);
  expect(doctorQuote.id).toBe(quote.id);
  await service.cash('user', 'DOCTOR', 'visit', quote.id, 150, invoice.itemsHash);
  await service.cash('user', 'CARE', 'visit', quote.id, 150, invoice.itemsHash);
  expect(ledger).toHaveLength(1); expect(balance).toBe(850);
  expect(db.providerCollection.findUnique).toHaveBeenCalledWith({ where: { bookingId: 'visit' } });
});
