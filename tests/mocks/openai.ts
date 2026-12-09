// Mock OpenAI client for tests
// Prevents actual API calls and billing during testing

const openaiMock = {
  chat: {
    completions: {
      create: jest.fn().mockResolvedValue({
        choices: [
          {
            message: {
              content: 'Based on your symptoms, I recommend scheduling a Doctor Visit through DOCNITY. Please consult a medical professional for proper diagnosis.',
            },
          },
        ],
      }),
    },
  },
};

export default openaiMock;
