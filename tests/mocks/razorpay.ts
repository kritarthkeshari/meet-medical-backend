// Mock Razorpay client for tests
// Prevents actual API calls during testing

const razorpayMock = {
  orders: {
    create: jest.fn().mockResolvedValue({
      id: 'order_test123',
      amount: 120000,
      currency: 'INR',
      receipt: 'receipt_test',
      status: 'created',
    }),
    fetch: jest.fn().mockResolvedValue({
      id: 'order_test123',
      amount: 120000,
      currency: 'INR',
      status: 'paid',
    }),
  },
  payments: {
    fetch: jest.fn().mockResolvedValue({
      id: 'pay_test123',
      amount: 120000,
      currency: 'INR',
      status: 'captured',
    }),
  },
};

export default razorpayMock;
export { razorpayMock as razorpay };
