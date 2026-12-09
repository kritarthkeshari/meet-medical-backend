import fs from 'fs';
import path from 'path';
import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import config from '../config';
import logger from './logger';

let isFirebaseInitialized = false;

interface ServiceAccountCredentials {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

/**
 * Describes an env value without revealing it, so a misconfigured credential
 * can be diagnosed from the logs without pasting key material into a terminal.
 */
function describeSecret(raw: string | undefined): string {
  if (!raw) return 'not set';
  const v = raw.trim();
  return [
    `length=${v.length}`,
    `startsWith=${JSON.stringify(v.slice(0, 12))}`,
    `hasBEGIN=${v.includes('BEGIN')}`,
    `hasLiteralBackslashN=${v.includes('\\n')}`,
    `hasRealNewline=${v.includes('\n')}`,
    `looksJson=${v.startsWith('{')}`,
  ].join(' ');
}

/**
 * Loads credentials from a service-account JSON, if one was supplied.
 *
 * Threading a PEM through .env/pm2/Docker is the fragile part of this setup —
 * newlines and quotes get mangled in half a dozen ways. Pointing at the JSON
 * file Google issues sidesteps all of it, so it is tried first.
 *
 * Accepts, in order:
 *   FIREBASE_SERVICE_ACCOUNT_PATH  — path to the .json on disk
 *   FIREBASE_SERVICE_ACCOUNT_JSON  — the JSON inline, raw or base64-encoded
 */
function loadServiceAccountJson(): ServiceAccountCredentials | null {
  const rawPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH?.trim();
  const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();

  let contents: string | null = null;

  if (rawPath) {
    const resolved = path.isAbsolute(rawPath)
      ? rawPath
      : path.join(process.cwd(), rawPath);
    if (!fs.existsSync(resolved)) {
      logger.error(`FIREBASE_SERVICE_ACCOUNT_PATH points at a missing file: ${resolved}`);
      return null;
    }
    contents = fs.readFileSync(resolved, 'utf8');
  } else if (rawJson) {
    contents = rawJson.startsWith('{')
      ? rawJson
      : Buffer.from(rawJson, 'base64').toString('utf8');
  }

  if (!contents) return null;

  const parsed = JSON.parse(contents);
  if (!parsed.project_id || !parsed.client_email || !parsed.private_key) {
    throw new Error(
      'Service account JSON is missing project_id, client_email or private_key.'
    );
  }

  return {
    projectId: parsed.project_id,
    clientEmail: parsed.client_email,
    privateKey: parsed.private_key,
  };
}

/**
 * Coerces a service-account private key into valid PEM.
 *
 * The same key arrives in a different shape depending on how the environment
 * was populated, and the previous single `.replace(/\\n/g, '\n')` only handled
 * one of them — the others failed with "Failed to parse private key":
 *
 *   - quoted in .env with literal \n escapes  (the documented form)
 *   - quoted, but the quotes end up inside the value
 *   - real multi-line newlines (dotenv, systemd, Docker env-file)
 *   - CRLF line endings, e.g. a key pasted through Windows
 *   - base64 of the whole PEM, a common way to avoid newline handling entirely
 */
function normalisePrivateKey(raw: string): string {
  let key = raw.trim();

  // Strip wrapping quotes that some shells and .env parsers leave behind.
  if (
    (key.startsWith('"') && key.endsWith('"')) ||
    (key.startsWith("'") && key.endsWith("'"))
  ) {
    key = key.slice(1, -1);
  }

  // Accept a base64-encoded PEM.
  if (!key.includes('BEGIN')) {
    try {
      const decoded = Buffer.from(key, 'base64').toString('utf8');
      if (decoded.includes('BEGIN')) key = decoded;
    } catch {
      // Not base64 — fall through and let the PEM check below report it.
    }
  }

  // Literal escapes -> real newlines, and normalise CRLF.
  key = key
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\r\n/g, '\n');

  // OpenSSL requires the trailing newline after the END line.
  return `${key.trim()}\n`;
}

try {
  // A service-account JSON wins when present: it carries the key verbatim and
  // avoids every newline/quoting pitfall of passing a PEM through the shell.
  const serviceAccount = loadServiceAccountJson();

  const credentials: ServiceAccountCredentials | null = serviceAccount
    ? {
        ...serviceAccount,
        privateKey: normalisePrivateKey(serviceAccount.privateKey),
      }
    : config.FIREBASE_PROJECT_ID && config.FIREBASE_CLIENT_EMAIL && config.FIREBASE_PRIVATE_KEY
      ? {
          projectId: config.FIREBASE_PROJECT_ID,
          clientEmail: config.FIREBASE_CLIENT_EMAIL,
          privateKey: normalisePrivateKey(config.FIREBASE_PRIVATE_KEY),
        }
      : null;

  if (credentials) {
    if (!credentials.privateKey.includes('BEGIN PRIVATE KEY')) {
      // Describe the value's shape so the cause is visible without anyone
      // having to echo a private key into a terminal.
      throw new Error(
        'Private key does not contain a PEM block. ' +
          `Value shape: ${describeSecret(
            serviceAccount ? serviceAccount.privateKey : config.FIREBASE_PRIVATE_KEY
          )}. ` +
          'Easiest fix: set FIREBASE_SERVICE_ACCOUNT_PATH to the service-account .json file.'
      );
    }

    if (getApps().length === 0) {
      initializeApp({ credential: cert(credentials) });
    }
    isFirebaseInitialized = true;
    // Name the project explicitly: a service account from a *different* Firebase
    // project initialises cleanly and then rejects every token as a sender
    // mismatch, which is otherwise indistinguishable from a dead token.
    logger.info(
      `Firebase Admin SDK initialized for project "${credentials.projectId}" ` +
        `(source: ${serviceAccount ? 'service-account JSON' : 'discrete env vars'}). ` +
        `This must match project_id in the apps' google-services.json.`
    );
  } else {
    const missing = [
      !config.FIREBASE_PROJECT_ID && 'FIREBASE_PROJECT_ID',
      !config.FIREBASE_CLIENT_EMAIL && 'FIREBASE_CLIENT_EMAIL',
      !config.FIREBASE_PRIVATE_KEY && 'FIREBASE_PRIVATE_KEY',
    ].filter(Boolean).join(', ');
    // Escalated from warn: with the SDK uninitialised every push notification
    // is dropped, so this must be impossible to miss in the boot logs.
    logger.error(
      `Firebase Admin SDK NOT initialized — missing ${missing}, and no ` +
        'FIREBASE_SERVICE_ACCOUNT_PATH/JSON supplied. All push notifications will be dropped.'
    );
  }
} catch (error) {
  logger.error(
    `Failed to initialize Firebase Admin SDK: ${(error as Error).message}. ` +
      'All push notifications will be dropped until this is fixed.'
  );
}

export const isFirebaseConfigured = () => isFirebaseInitialized;

/**
 * Decodes and verifies a Firebase ID Token.
 * @param idToken JWT token sent by the mobile/web client.
 * @returns Object with phone number if verified.
 */
export async function verifyFirebaseToken(idToken: string): Promise<{ phoneNumber: string; name?: string; email?: string }> {
  if (!isFirebaseInitialized) {
    throw new Error('Firebase Admin SDK is not initialized.');
  }

  try {
    const decodedToken = await getAuth().verifyIdToken(idToken);
    if (!decodedToken.phone_number) {
      throw new Error('Firebase token does not contain a verified phone number.');
    }

    return {
      phoneNumber: decodedToken.phone_number,
      name: decodedToken.name,
      email: decodedToken.email,
    };
  } catch (error) {
    logger.error(`Firebase token verification failed: ${(error as Error).message}`);
    throw new Error(`Authentication failed: ${(error as Error).message}`);
  }
}
