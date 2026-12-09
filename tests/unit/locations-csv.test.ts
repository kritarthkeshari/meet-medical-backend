import {
  CsvFormatError,
  ExistingLocation,
  MAX_IMPORT_ROWS,
  csvCell,
  locationsToCsv,
  parseCsv,
  planLocationImport,
} from '../../src/modules/locations/locations-csv';

const patia: ExistingLocation = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'Bhubaneswar - Patia',
  city: 'Bhubaneswar',
  state: 'Odisha',
  pincode: '751024',
  centerLat: 20.35,
  centerLng: 85.82,
  radiusKm: 15,
  isActive: true,
};

const HEADER = 'id,name,city,state,pincode,centerLat,centerLng,radiusKm,isActive';

describe('parseCsv', () => {
  it('handles BOM, quotes, escaped quotes, embedded commas/newlines and CRLF', () => {
    const rows = parseCsv('﻿a,b,c\r\n"x, y","say ""hi""","line1\nline2"\r\n\r\n1,,3\n');
    expect(rows).toEqual([
      ['a', 'b', 'c'],
      ['x, y', 'say "hi"', 'line1\nline2'],
      ['1', '', '3'],
    ]);
  });

  it('rejects an unterminated quote', () => {
    expect(() => parseCsv('a,"b\n1,2')).toThrow(CsvFormatError);
  });
});

describe('csv export', () => {
  it('round-trips through the importer as an unchanged skip', () => {
    const csv = locationsToCsv([patia]);
    expect(csv.split('\r\n')[0]).toBe(HEADER);
    const plan = planLocationImport(csv, [patia]);
    expect(plan.summary).toMatchObject({ total: 1, skip: 1, error: 0 });
    expect(plan.rows[0]).toMatchObject({ action: 'skip', matchedBy: 'id', id: patia.id });
  });

  it('guards formula injection but keeps negative numbers', () => {
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell(-12.5)).toBe('-12.5');
  });
});

describe('planLocationImport', () => {
  it('creates, updates by natural key, and validates per row', () => {
    const csv = [
      HEADER,
      ',Cuttack - Buxi Bazar,Cuttack,Odisha,753001,20.46,85.88,,', // create, defaults
      ',bhubaneswar  - patia,BHUBANESWAR,,,,,20,', // update by name+city: radius only
      ',No City,,Odisha,,1,1,,', // missing city
      ',Bad Pin,Puri,Odisha,12345,19.8,85.8,,', // bad pincode
      ',No Coords,Puri,,,,,,', // new without lat/lng
      ',Cuttack - Buxi Bazar,cuttack,,,20.4,85.8,,', // duplicate of row 2
      '22222222-2222-4222-8222-222222222222,Ghost,Puri,,,1,1,,', // unknown id
      ',Lat Bad,Puri,,,abc,85,,maybe', // bad number + bad bool
    ].join('\n');

    const plan = planLocationImport(csv, [patia]);
    const byRow = Object.fromEntries(plan.rows.map((r) => [r.row, r]));

    expect(byRow[2]).toMatchObject({
      action: 'create',
      data: { name: 'Cuttack - Buxi Bazar', radiusKm: 15, isActive: true, pincode: '753001' },
    });
    expect(byRow[3]).toMatchObject({ action: 'update', matchedBy: 'name+city', id: patia.id });
    // name/city casing differs from the stored one, so they're updated too.
    expect(byRow[3].changes).toMatchObject({ radiusKm: 20 });
    expect(byRow[4].errors).toContain('City is required.');
    expect(byRow[5].errors[0]).toMatch(/Invalid pincode/);
    expect(byRow[6].errors).toEqual(
      expect.arrayContaining(['Latitude is required for a new location.', 'Longitude is required for a new location.'])
    );
    expect(byRow[7].errors[0]).toMatch(/Duplicate of row 2/);
    expect(byRow[8].errors[0]).toMatch(/No location with id/);
    expect(byRow[9].errors).toEqual(
      expect.arrayContaining([expect.stringMatching(/not a number/), expect.stringMatching(/must be true or false/)])
    );
    expect(plan.summary).toEqual({ total: 8, create: 1, update: 1, skip: 0, error: 6 });
  });

  it('accepts header aliases and rejects a missing required column', () => {
    const ok = planLocationImport('Name,City,Latitude,Longitude,Active\nA,B,1,2,no', []);
    expect(ok.rows[0]).toMatchObject({ action: 'create', data: { centerLat: 1, centerLng: 2, isActive: false } });
    expect(() => planLocationImport('name,state\nA,B', [])).toThrow(/Missing required column "city"/);
  });

  it('enforces the row limit', () => {
    const body = Array.from({ length: MAX_IMPORT_ROWS + 1 }, (_, i) => `L${i},C,1,1`).join('\n');
    expect(() => planLocationImport(`name,city,lat,lng\n${body}`, [])).toThrow(/Too many rows/);
  });

  it('blocks renaming by id onto another location', () => {
    const other: ExistingLocation = { ...patia, id: '33333333-3333-4333-8333-333333333333', name: 'Other' };
    const plan = planLocationImport(`id,name,city\n${other.id},${patia.name},${patia.city}`, [patia, other]);
    expect(plan.rows[0].action).toBe('error');
    expect(plan.rows[0].errors[0]).toMatch(/already uses the name/);
  });
});
