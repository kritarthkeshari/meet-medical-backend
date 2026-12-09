/**
 * Pure CSV export/import helpers for the admin Locations page. No database
 * access here: the service passes in the existing locations, so the parsing and
 * per-row validation can be unit tested on their own.
 */
import { MAX_RADIUS_KM, MIN_RADIUS_KM } from './serviceability.config';

/** Export columns, in order. Import accepts the same header (case-insensitive). */
export const LOCATION_CSV_COLUMNS = [
  'id',
  'name',
  'city',
  'state',
  'pincode',
  'centerLat',
  'centerLng',
  'radiusKm',
  'isActive',
] as const;

export type LocationCsvColumn = (typeof LOCATION_CSV_COLUMNS)[number];

/** Hard ceiling on data rows per import, so one request can't run unbounded writes. */
export const MAX_IMPORT_ROWS = 2000;

/** Default coverage radius for a new location when the CSV leaves it blank. */
export const DEFAULT_RADIUS_KM = 15;

/** Indian PIN code: six digits, never starting with 0. */
export const PINCODE_PATTERN = /^[1-9][0-9]{5}$/;

export interface ExistingLocation {
  id: string;
  name: string;
  city: string;
  state: string | null;
  pincode: string | null;
  centerLat: number;
  centerLng: number;
  radiusKm: number;
  isActive: boolean;
}

export interface LocationWriteData {
  name: string;
  city: string;
  state: string | null;
  pincode: string | null;
  centerLat: number;
  centerLng: number;
  radiusKm: number;
  isActive: boolean;
}

export type ImportAction = 'create' | 'update' | 'skip' | 'error';

export interface ImportRowResult {
  /** 1-based line in the spreadsheet, counting the header as row 1. */
  row: number;
  action: ImportAction;
  /** Set for updates/skips: the location the row matched. */
  id?: string;
  matchedBy?: 'id' | 'name+city';
  name: string;
  city: string;
  errors: string[];
  /** For updates: the fields that change. */
  changes?: Partial<LocationWriteData>;
  /** For creates: the full record to insert. */
  data?: LocationWriteData;
}

export interface ImportPlan {
  rows: ImportRowResult[];
  summary: { total: number; create: number; update: number; skip: number; error: number };
}

export class CsvFormatError extends Error {}

// ── CSV writing ──────────────────────────────────────────────────────────────

/**
 * Quote a cell when needed, and neutralise spreadsheet formula injection: a cell
 * beginning with = + - @ would be evaluated by Excel, so prefix it with '.
 * Plain negative numbers (e.g. a longitude) are left alone.
 */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let s = String(value);
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

/** CSV text (CRLF, no BOM) for the given locations, header first. */
export function locationsToCsv(locations: ExistingLocation[]): string {
  const lines = [LOCATION_CSV_COLUMNS.join(',')];
  for (const loc of locations) {
    lines.push(
      [
        loc.id,
        loc.name,
        loc.city,
        loc.state ?? '',
        loc.pincode ?? '',
        loc.centerLat,
        loc.centerLng,
        loc.radiusKm,
        loc.isActive ? 'true' : 'false',
      ]
        .map(csvCell)
        .join(',')
    );
  }
  return lines.join('\r\n') + '\r\n';
}

// ── CSV reading ──────────────────────────────────────────────────────────────

/**
 * RFC 4180 parser: quoted fields, doubled quotes, commas and newlines inside
 * quotes, CRLF or LF line ends, and a leading UTF-8 BOM (Excel adds one).
 * Fully blank lines are dropped.
 */
export function parseCsv(text: string): string[][] {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let i = 0;

  const endRow = () => {
    row.push(field);
    field = '';
    if (!(row.length === 1 && row[0].trim() === '')) rows.push(row);
    row = [];
  };

  while (i < src.length) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }
    if (ch === '"' && field === '') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      endRow();
      if (src[i + 1] === '\n') i++;
    } else if (ch === '\n') {
      endRow();
    } else {
      field += ch;
    }
    i++;
  }
  if (inQuotes) throw new CsvFormatError('The file ends inside a quoted value — check for an unmatched " character.');
  if (field !== '' || row.length > 0) endRow();
  return rows;
}

const HEADER_ALIASES: Record<string, LocationCsvColumn> = {
  id: 'id',
  locationid: 'id',
  name: 'name',
  locationname: 'name',
  city: 'city',
  state: 'state',
  pincode: 'pincode',
  pin: 'pincode',
  pincodes: 'pincode',
  zip: 'pincode',
  postalcode: 'pincode',
  centerlat: 'centerLat',
  lat: 'centerLat',
  latitude: 'centerLat',
  centerlng: 'centerLng',
  lng: 'centerLng',
  lon: 'centerLng',
  long: 'centerLng',
  longitude: 'centerLng',
  radiuskm: 'radiusKm',
  radius: 'radiusKm',
  isactive: 'isActive',
  active: 'isActive',
  status: 'isActive',
};

function headerKey(h: string): LocationCsvColumn | undefined {
  return HEADER_ALIASES[h.toLowerCase().replace(/[^a-z]/g, '')];
}

/** Undo the ' prefix csvCell adds, so a round-tripped export imports cleanly. */
function cleanCell(v: string | undefined): string {
  const s = (v ?? '').trim();
  return /^'[=+\-@]/.test(s) ? s.slice(1) : s;
}

function parseBool(v: string): boolean | undefined {
  const s = v.toLowerCase();
  if (['true', 'yes', 'y', '1', 'active'].includes(s)) return true;
  if (['false', 'no', 'n', '0', 'inactive'].includes(s)) return false;
  return undefined;
}

const naturalKey = (name: string, city: string) =>
  `${name.trim().toLowerCase().replace(/\s+/g, ' ')}|${city.trim().toLowerCase().replace(/\s+/g, ' ')}`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Turn CSV text into a per-row plan against the existing locations. Rows are
 * matched by `id` when given, otherwise by name + city (case/space-insensitive).
 * Blank optional cells on an update mean "keep the current value".
 */
export function planLocationImport(csv: string, existing: ExistingLocation[]): ImportPlan {
  const table = parseCsv(csv);
  if (table.length === 0) throw new CsvFormatError('The file is empty.');

  const header = table[0].map((h) => headerKey(h));
  for (const required of ['name', 'city'] as const) {
    if (!header.includes(required)) {
      throw new CsvFormatError(`Missing required column "${required}". Expected columns: ${LOCATION_CSV_COLUMNS.join(', ')}.`);
    }
  }
  const dataRows = table.slice(1);
  if (dataRows.length === 0) throw new CsvFormatError('The file has a header but no data rows.');
  if (dataRows.length > MAX_IMPORT_ROWS) {
    throw new CsvFormatError(`Too many rows (${dataRows.length}). Import at most ${MAX_IMPORT_ROWS} locations per file.`);
  }

  const byId = new Map(existing.map((l) => [l.id, l]));
  const byKey = new Map<string, ExistingLocation>();
  for (const l of existing) {
    const k = naturalKey(l.name, l.city);
    if (!byKey.has(k)) byKey.set(k, l);
  }

  const seenKeys = new Map<string, number>();
  const seenIds = new Map<string, number>();
  const rows: ImportRowResult[] = [];

  dataRows.forEach((cells, index) => {
    const rowNo = index + 2;
    const get = (col: LocationCsvColumn): string => {
      const at = header.indexOf(col);
      return at === -1 ? '' : cleanCell(cells[at]);
    };
    const errors: string[] = [];

    const id = get('id');
    const name = get('name').replace(/\s+/g, ' ');
    const city = get('city').replace(/\s+/g, ' ');
    const state = get('state');
    const pincode = get('pincode').replace(/\s+/g, '');
    const latRaw = get('centerLat');
    const lngRaw = get('centerLng');
    const radiusRaw = get('radiusKm');
    const activeRaw = get('isActive');

    if (!name) errors.push('Name is required.');
    if (!city) errors.push('City is required.');
    if (name.length > 200) errors.push('Name is too long (max 200 characters).');
    if (city.length > 100) errors.push('City is too long (max 100 characters).');
    if (pincode && !PINCODE_PATTERN.test(pincode)) errors.push(`Invalid pincode "${pincode}" — expected 6 digits.`);

    const num = (raw: string, label: string, min: number, max: number): number | undefined => {
      if (!raw) return undefined;
      const n = Number(raw);
      if (!Number.isFinite(n)) {
        errors.push(`${label} "${raw}" is not a number.`);
        return undefined;
      }
      if (n < min || n > max) {
        errors.push(`${label} must be between ${min} and ${max}.`);
        return undefined;
      }
      return n;
    };
    const centerLat = num(latRaw, 'Latitude', -90, 90);
    const centerLng = num(lngRaw, 'Longitude', -180, 180);
    const radiusKm = num(radiusRaw, 'Radius (km)', MIN_RADIUS_KM, MAX_RADIUS_KM);
    let isActive: boolean | undefined;
    if (activeRaw) {
      isActive = parseBool(activeRaw);
      if (isActive === undefined) errors.push(`isActive "${activeRaw}" must be true or false.`);
    }

    // Match to an existing location.
    let match: ExistingLocation | undefined;
    let matchedBy: ImportRowResult['matchedBy'];
    if (id) {
      if (!UUID.test(id)) errors.push(`Invalid id "${id}".`);
      else {
        match = byId.get(id);
        if (!match) errors.push(`No location with id ${id}. Clear the id cell to create it as new.`);
        else matchedBy = 'id';
      }
    } else if (name && city) {
      match = byKey.get(naturalKey(name, city));
      if (match) matchedBy = 'name+city';
    }

    // Duplicates inside the file.
    if (name && city) {
      const k = naturalKey(name, city);
      const first = seenKeys.get(k);
      if (first !== undefined) errors.push(`Duplicate of row ${first} (same name and city).`);
      else seenKeys.set(k, rowNo);
    }
    if (match) {
      const first = seenIds.get(match.id);
      if (first !== undefined) errors.push(`Row ${first} already updates this location.`);
      else seenIds.set(match.id, rowNo);
    }
    // Renaming by id onto another location's name + city would create a duplicate.
    if (match && matchedBy === 'id' && name && city) {
      const clash = byKey.get(naturalKey(name, city));
      if (clash && clash.id !== match.id) errors.push(`Another location already uses the name "${name}" in ${city}.`);
    }

    if (!match) {
      if (centerLat === undefined && !latRaw) errors.push('Latitude is required for a new location.');
      if (centerLng === undefined && !lngRaw) errors.push('Longitude is required for a new location.');
    }

    const base = { row: rowNo, name, city, ...(match ? { id: match.id, matchedBy } : {}) };
    if (errors.length > 0) {
      rows.push({ ...base, action: 'error', errors });
      return;
    }

    if (!match) {
      rows.push({
        ...base,
        action: 'create',
        errors,
        data: {
          name,
          city,
          state: state || null,
          pincode: pincode || null,
          centerLat: centerLat as number,
          centerLng: centerLng as number,
          radiusKm: radiusKm ?? DEFAULT_RADIUS_KM,
          isActive: isActive ?? true,
        },
      });
      return;
    }

    const changes: Partial<LocationWriteData> = {};
    if (name !== match.name) changes.name = name;
    if (city !== match.city) changes.city = city;
    if (state && state !== (match.state ?? '')) changes.state = state;
    if (pincode && pincode !== (match.pincode ?? '')) changes.pincode = pincode;
    if (centerLat !== undefined && centerLat !== match.centerLat) changes.centerLat = centerLat;
    if (centerLng !== undefined && centerLng !== match.centerLng) changes.centerLng = centerLng;
    if (radiusKm !== undefined && radiusKm !== match.radiusKm) changes.radiusKm = radiusKm;
    if (isActive !== undefined && isActive !== match.isActive) changes.isActive = isActive;

    rows.push({ ...base, action: Object.keys(changes).length ? 'update' : 'skip', errors, changes });
  });

  const count = (a: ImportAction) => rows.filter((r) => r.action === a).length;
  return {
    rows,
    summary: { total: rows.length, create: count('create'), update: count('update'), skip: count('skip'), error: count('error') },
  };
}
