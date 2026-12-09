import winston from 'winston';
import path from 'path';

// Define log level and colors
const levels = {
  error: 0,
  warn: 1,
  info: 2,
  http: 3,
  debug: 4,
};

const colors = {
  error: 'red',
  warn: 'yellow',
  info: 'green',
  http: 'magenta',
  debug: 'white',
};

winston.addColors(colors);

// Define formatting rules
const format = winston.format.combine(
  winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss:ms' }),
  winston.format.colorize({ all: true }),
  winston.format.printf(
    (info) => `[${info.timestamp}] [${info.level}]: ${info.message}`
  )
);

// Define log files location (storing under log directory in app root)
const logDirectory = path.join(__dirname, '../../logs');

// Define transports (console and separate files for logs)
const transports = [
  new winston.transports.Console(),
  new winston.transports.File({
    filename: path.join(logDirectory, 'error.log'),
    level: 'error',
    format: winston.format.combine(winston.format.uncolorize(), winston.format.json()),
  }),
  new winston.transports.File({
    filename: path.join(logDirectory, 'combined.log'),
    format: winston.format.combine(winston.format.uncolorize(), winston.format.json()),
  }),
  new winston.transports.File({
    filename: path.join(logDirectory, 'audit.log'),
    level: 'info',
    format: winston.format.combine(winston.format.uncolorize(), winston.format.json()),
  }),
];

// Create the winston logger
export const logger = winston.createLogger({
  level: process.env.NODE_ENV === 'development' ? 'debug' : 'info',
  levels,
  format,
  transports,
});

// Helper wrapper for audits
export const logAudit = (action: string, userId: string | null, details: string, ipAddress?: string) => {
  logger.info(`[AUDIT] Action: ${action} | User: ${userId || 'GUEST'} | Details: ${details} | IP: ${ipAddress || 'UNKNOWN'}`);
};

export default logger;
