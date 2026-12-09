// The uuid package ships ESM only, which ts-jest's CommonJS runtime cannot load.
import { randomUUID } from 'node:crypto';
export const v4 = () => randomUUID();
export default { v4 };
