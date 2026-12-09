import { Response } from 'express';

export const sendSuccess = (res: Response, message: string, data?: any, statusCode: number = 200) => {
  res.status(statusCode).json({
    success: true,
    status: 'success',
    message,
    data
  });
};

export const sendError = (res: Response, message: string, statusCode: number = 400) => {
  res.status(statusCode).json({
    status: 'error',
    message
  });
};
