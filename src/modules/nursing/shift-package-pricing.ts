/**
 * Shift packages: a care package that carries its own shifts and price, built
 * in the package editor instead of across the shifts, pricing and long-stay
 * screens.
 *
 * A package offers one or more shifts (12 h day, 12 h night, 24 h …), each
 * with its own rate per shift. The patient books one of them.
 *
 *   base amount     rate per shift × shifts per day × days × nurses
 *   package disc.   PERCENTAGE  round(base × value / 100)
 *                   FLAT        value for the package as sold (its own days,
 *                               one nurse), pro-rated for other days / nurses
 *   nurse disc.     the highest "N+ nurses" tier the booking reaches, on what
 *                   is left after the package discount (FLAT pro-rated by days)
 *   final price     base − package disc. − nurse disc., never below zero
 *   long stay       the package's own tiers, on the final price; when a package
 *                   has none, the service-wide tiers still apply (older packages)
 *
 * Pure functions only: the admin save, the public listing, the quote and the
 * booking all call these, so every figure the patient sees is the figure
 * charged.
 */

export const DISCOUNT_TYPES = ['PERCENTAGE', 'FLAT'] as const;
export type DiscountType = (typeof DISCOUNT_TYPES)[number];

export const SHIFT_PACKAGE = 'SHIFT';

export interface LongStayTier {
  minDays: number;
  type: DiscountType;
  value: number;
  label: string;
}

export interface NurseTier {
  minNurses: number;
  type: DiscountType;
  value: number;
  label: string;
}

export interface ShiftOption {
  /** Stable key the app books by. */
  id: string;
  label: string;
  hours: number;
  /** "HH:MM" IST. */
  startTime: string | null;
  shiftsPerDay: number;
  ratePerShift: number;
}

export interface ShiftPackageFields {
  id?: string;
  pricingModel?: string | null;
  shiftHours?: number | null;
  shiftStartTime?: string | null;
  shiftsPerDay?: number | null;
  ratePerShift?: unknown;
  discountType?: string | null;
  discountValue?: unknown;
  longStayDiscounts?: unknown;
  shiftOptions?: unknown;
  nurseDiscounts?: unknown;
  durationDays?: number | null;
}

type Applied = { type: DiscountType; value: number; amount: number };

export interface ShiftPackagePrice {
  option: ShiftOption;
  ratePerShift: number;
  shiftsPerDay: number;
  days: number;
  nurses: number;
  /** ratePerShift × shiftsPerDay, per nurse. */
  dailyRate: number;
  baseAmount: number;
  discount: Applied | null;
  nurseDiscount: (Applied & { minNurses: number; label: string }) | null;
  finalPrice: number;
  /** finalPrice ÷ days ÷ nurses, rounded. */
  effectivePerDay: number;
}

const toNum = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(typeof v === 'object' && v !== null && 'toString' in v ? String(v) : v);
  return Number.isFinite(n) ? n : null;
};

export function normaliseDiscountType(v: unknown): DiscountType | null {
  const s = String(v ?? '').trim().toUpperCase();
  if (s === 'PERCENT' || s === 'PERCENTAGE' || s === '%') return 'PERCENTAGE';
  if (s === 'FLAT' || s === 'AMOUNT' || s === 'FIXED') return 'FLAT';
  return null;
}

/** "8:00", "08:00", "8:00 AM", "20:00" → "HH:MM", or null. */
export function normaliseStartTime(v: unknown): string | null {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const m = /^(\d{1,2}):(\d{2})\s*(am|pm)?$/i.exec(s);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2]);
  const ap = m[3]?.toLowerCase();
  if (ap) {
    if (h < 1 || h > 12) return null;
    if (ap === 'pm' && h !== 12) h += 12;
    if (ap === 'am' && h === 12) h = 0;
  }
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

/** "8:00 AM – 8:00 PM" for a shift starting at [start] lasting [hours]. */
export function shiftWindowLabel(start: string | null | undefined, hours: number | null | undefined): string | null {
  if (!start || !hours) return null;
  const [h, m] = start.split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  const fmt = (mins: number) => {
    const t = ((mins % 1440) + 1440) % 1440;
    const hh = Math.floor(t / 60);
    const mm = t % 60;
    const ap = hh >= 12 ? 'PM' : 'AM';
    const h12 = hh % 12 === 0 ? 12 : hh % 12;
    return `${h12}:${String(mm).padStart(2, '0')} ${ap}`;
  };
  const from = h * 60 + m;
  return `${fmt(from)} – ${fmt(from + hours * 60)}`;
}

/** "12 H Day", "12 H Night", "24 H Live-in" when the admin left the label blank. */
export function defaultShiftLabel(hours: number, start: string | null): string {
  if (hours >= 24) return '24 H Live-in';
  const h = start ? Number(start.split(':')[0]) : 8;
  const night = h >= 18 || h < 5;
  return `${hours} H ${night ? 'Night' : 'Day'}`;
}

/** A discount amount on [base], never more than the base. */
export function discountAmount(type: DiscountType, value: number, base: number): number {
  if (!(value > 0) || !(base > 0)) return 0;
  const raw = type === 'PERCENTAGE' ? Math.round((base * Math.min(100, value)) / 100) : Math.round(value);
  return Math.max(0, Math.min(base, raw));
}

/**
 * The shifts a package offers. Packages saved before shift options keep their
 * single shift as the one option, under the id "default".
 */
export function readShiftOptions(plan: ShiftPackageFields | null | undefined): ShiftOption[] {
  if (!plan) return [];
  const out: ShiftOption[] = [];
  if (Array.isArray(plan.shiftOptions)) {
    for (const raw of plan.shiftOptions as any[]) {
      const rate = toNum(raw?.ratePerShift);
      const hours = Math.floor(Number(raw?.hours));
      if (rate == null || rate <= 0 || !Number.isInteger(hours) || hours < 1 || hours > 24) continue;
      const start = normaliseStartTime(raw?.startTime);
      const perDay = Math.max(1, Math.floor(Number(raw?.shiftsPerDay) || 1));
      const id = typeof raw?.id === 'string' && raw.id.trim() ? raw.id.trim() : `opt-${out.length + 1}`;
      out.push({
        id,
        label: typeof raw?.label === 'string' && raw.label.trim() ? raw.label.trim() : defaultShiftLabel(hours, start),
        hours,
        startTime: start,
        shiftsPerDay: perDay,
        ratePerShift: rate,
      });
    }
  }
  if (out.length > 0) return out;
  const rate = toNum(plan.ratePerShift);
  if (plan.pricingModel !== SHIFT_PACKAGE || rate == null || rate <= 0) return [];
  const hours = Math.max(1, Math.floor(Number(plan.shiftHours) || 12));
  const start = normaliseStartTime(plan.shiftStartTime);
  return [{
    id: 'default',
    label: defaultShiftLabel(hours, start),
    hours,
    startTime: start,
    shiftsPerDay: Math.max(1, Math.floor(Number(plan.shiftsPerDay) || 1)),
    ratePerShift: rate,
  }];
}

export function isShiftPackage(plan: ShiftPackageFields | null | undefined): boolean {
  return !!plan && plan.pricingModel === SHIFT_PACKAGE && readShiftOptions(plan).length > 0;
}

/** The option [id] names, else the first. Null when the package offers none or [id] is unknown. */
export function pickShiftOption(plan: ShiftPackageFields, id?: string | null): ShiftOption | null {
  const options = readShiftOptions(plan);
  if (!id) return options[0] ?? null;
  return options.find((o) => o.id === id) ?? null;
}

function readTiers<T>(raw: unknown, key: 'minDays' | 'minNurses', min: number, label: (n: number, t: DiscountType, v: number) => string): (T & { type: DiscountType; value: number; label: string })[] {
  if (!Array.isArray(raw)) return [];
  const tiers: any[] = [];
  for (const row of raw) {
    const n = Math.floor(Number((row as any)?.[key]));
    const type = normaliseDiscountType((row as any)?.type) ?? 'FLAT';
    const value = Number((row as any)?.value ?? (row as any)?.amount);
    if (!Number.isInteger(n) || n < min || !Number.isFinite(value) || value <= 0) continue;
    if (type === 'PERCENTAGE' && value > 100) continue;
    const text = typeof (row as any)?.label === 'string' && (row as any).label.trim() ? (row as any).label.trim() : label(n, type, value);
    tiers.push({ [key]: n, type, value, label: text });
  }
  return tiers.sort((a, b) => b[key] - a[key]);
}

const offText = (t: DiscountType, v: number) => (t === 'PERCENTAGE' ? `${v}% off` : `₹${v} off`);

/** The package's long-stay tiers, cleaned, longest stay first. */
export function readLongStayTiers(raw: unknown): LongStayTier[] {
  return readTiers<{ minDays: number }>(raw, 'minDays', 1, (n, t, v) => `${n}+ day stay ${offText(t, v)}`);
}

/** The package's nurse tiers, cleaned, most nurses first. Tiers start at 2 nurses. */
export function readNurseTiers(raw: unknown): NurseTier[] {
  return readTiers<{ minNurses: number }>(raw, 'minNurses', 2, (n, t, v) => `${n}+ nurses ${offText(t, v)}`);
}

/**
 * The price of a shift package in one of its shifts for [days] days and
 * [nurses] nurses. [days] defaults to the package's own length; [ratePerShift]
 * to the option's own (pass an area's rate to price it there).
 */
export function priceShiftPackage(
  plan: ShiftPackageFields,
  opts: { days?: number | null; nurses?: number | null; ratePerShift?: number | null; option?: ShiftOption | null } = {},
): ShiftPackagePrice {
  const option = opts.option ?? pickShiftOption(plan) ?? {
    id: 'default', label: 'Shift', hours: 12, startTime: null, shiftsPerDay: 1, ratePerShift: 0,
  };
  const planDays = Math.max(1, Math.floor(Number(plan.durationDays) || 1));
  const days = Math.max(1, Math.floor(Number(opts.days) || planDays));
  const nurses = Math.max(1, Math.floor(Number(opts.nurses) || 1));
  const rate = (opts.ratePerShift != null && opts.ratePerShift > 0 ? opts.ratePerShift : null) ?? option.ratePerShift;
  const shiftsPerDay = option.shiftsPerDay;

  const dailyRate = rate * shiftsPerDay;
  const baseAmount = Math.round(dailyRate * days) * nurses;

  // A flat amount is set for the package as sold (its own days, one nurse).
  const scaleFlat = (value: number, perNurse: boolean) =>
    Math.round((value * days * (perNurse ? nurses : 1)) / planDays);

  const type = normaliseDiscountType(plan.discountType);
  const value = toNum(plan.discountValue) ?? 0;
  let discount: ShiftPackagePrice['discount'] = null;
  if (type && value > 0) {
    const amount = discountAmount(type, type === 'FLAT' ? scaleFlat(value, true) : value, baseAmount);
    if (amount > 0) discount = { type, value, amount };
  }

  const afterPackage = baseAmount - (discount?.amount ?? 0);
  let nurseDiscount: ShiftPackagePrice['nurseDiscount'] = null;
  const tier = readNurseTiers(plan.nurseDiscounts).find((t) => t.minNurses <= nurses);
  if (tier) {
    const amount = discountAmount(tier.type, tier.type === 'FLAT' ? scaleFlat(tier.value, false) : tier.value, afterPackage);
    if (amount > 0) nurseDiscount = { type: tier.type, value: tier.value, amount, minNurses: tier.minNurses, label: tier.label };
  }

  const finalPrice = Math.max(0, afterPackage - (nurseDiscount?.amount ?? 0));
  return {
    option: { ...option, ratePerShift: rate },
    ratePerShift: rate,
    shiftsPerDay,
    days,
    nurses,
    dailyRate,
    baseAmount,
    discount,
    nurseDiscount,
    finalPrice,
    effectivePerDay: Math.round(finalPrice / days / nurses),
  };
}

/** The best tier a booking of [days] days clears, applied to [total]. */
export function applyLongStayTiers(
  tiers: LongStayTier[],
  days: number,
  total: number,
): { total: number; discount: { amount: number; minDays: number; label: string; type: DiscountType; value: number } | null } {
  const best = tiers.find((t) => t.minDays <= days);
  if (!best) return { total, discount: null };
  const amount = discountAmount(best.type, best.value, total);
  if (amount <= 0) return { total, discount: null };
  return {
    total: Math.round((total - amount) * 100) / 100,
    discount: { amount, minDays: best.minDays, label: best.label, type: best.type, value: best.value },
  };
}

function checkTiers(name: string, raw: unknown, read: (r: unknown) => { value: number }[], key: 'minDays' | 'minNurses', what: string) {
  if (!Array.isArray(raw)) return null;
  const tiers = read(raw) as any[];
  if (tiers.length !== raw.length) {
    throw new Error(key === 'minDays'
      ? `${name}: each long-stay discount needs whole days (1 or more) and a value above zero (percentages up to 100).`
      : `${name}: each nurse discount needs 2 or more nurses and a value above zero (percentages up to 100).`);
  }
  const seen = new Set<number>();
  for (const t of tiers) {
    if (seen.has(t[key])) throw new Error(`${name} has two ${what} discounts for ${t[key]}. Keep one.`);
    seen.add(t[key]);
  }
  return tiers.length ? tiers : null;
}

/**
 * Validates and normalises one package's pricing fields as the admin sent
 * them. Returns the columns to store. For a shift package `price` is the
 * cheapest shift's final package price, and the first shift is mirrored into
 * the single-shift columns, so every older reader still sees a sensible figure.
 * Throws a message meant for the admin.
 */
export function readShiftPackageInput(cp: any): {
  pricingModel: string | null;
  shiftHours: number | null;
  shiftStartTime: string | null;
  shiftsPerDay: number | null;
  ratePerShift: number | null;
  discountType: DiscountType | null;
  discountValue: number | null;
  longStayDiscounts: LongStayTier[] | null;
  nurseDiscounts: NurseTier[] | null;
  shiftOptions: ShiftOption[] | null;
  price?: number;
} {
  const name = cp?.name ? `"${cp.name}"` : 'This package';
  const longStay = checkTiers(name, cp?.longStayDiscounts, readLongStayTiers, 'minDays', 'long-stay') as LongStayTier[] | null;
  const nurseTiers = checkTiers(name, cp?.nurseDiscounts, readNurseTiers, 'minNurses', 'nurse') as NurseTier[] | null;

  const rawOptions: any[] = Array.isArray(cp?.shiftOptions) && cp.shiftOptions.length > 0
    ? cp.shiftOptions
    : (cp?.ratePerShift !== undefined && cp?.ratePerShift !== null && cp?.ratePerShift !== ''
      ? [{ id: 'default', hours: cp?.shiftHours, startTime: cp?.shiftStartTime, shiftsPerDay: cp?.shiftsPerDay ?? 1, ratePerShift: cp?.ratePerShift }]
      : []);
  const wantsShift = String(cp?.pricingModel ?? '').toUpperCase() === SHIFT_PACKAGE || rawOptions.length > 0;
  const discountType = normaliseDiscountType(cp?.discountType);
  const discountValue = toNum(cp?.discountValue);
  if (discountValue != null && discountValue < 0) throw new Error(`${name}: the discount cannot be negative.`);
  if (discountType === 'PERCENTAGE' && discountValue != null && discountValue > 100) {
    throw new Error(`${name}: a percentage discount cannot be above 100%.`);
  }

  if (!wantsShift) {
    return {
      pricingModel: null,
      shiftHours: null,
      shiftStartTime: null,
      shiftsPerDay: null,
      ratePerShift: null,
      discountType: discountValue ? discountType : null,
      discountValue: discountType && discountValue ? discountValue : null,
      longStayDiscounts: longStay,
      nurseDiscounts: nurseTiers,
      shiftOptions: null,
    };
  }

  if (rawOptions.length === 0) throw new Error(`${name} needs at least one shift with a rate per shift.`);
  if (rawOptions.length > 8) throw new Error(`${name} can offer up to 8 shifts.`);
  const options: ShiftOption[] = [];
  const ids = new Set<string>();
  rawOptions.forEach((raw, i) => {
    const which = rawOptions.length > 1 ? `${name}, shift ${i + 1}` : name;
    const rate = toNum(raw?.ratePerShift);
    if (rate == null || rate <= 0) throw new Error(`${which} needs a rate per shift above zero.`);
    const hours = Math.floor(Number(raw?.hours));
    if (!Number.isInteger(hours) || hours < 1 || hours > 24) throw new Error(`${which} needs a shift length between 1 and 24 hours.`);
    const perDay = Math.floor(Number(raw?.shiftsPerDay ?? 1));
    if (!Number.isInteger(perDay) || perDay < 1 || perDay * hours > 24) {
      throw new Error(`${which}: ${perDay} shift(s) of ${hours} hours do not fit in a day.`);
    }
    const start = raw?.startTime ? normaliseStartTime(raw.startTime) : null;
    if (raw?.startTime && !start) throw new Error(`${which}: the shift start time should look like 08:00.`);
    let id = typeof raw?.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(raw.id) ? raw.id : `opt-${i + 1}`;
    while (ids.has(id)) id = `${id}-${i + 1}`;
    ids.add(id);
    const label = typeof raw?.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, 40) : defaultShiftLabel(hours, start);
    options.push({ id, label, hours, startTime: start, shiftsPerDay: perDay, ratePerShift: rate });
  });
  const days = Math.floor(Number(cp?.durationDays));
  if (!Number.isInteger(days) || days < 1 || days > 366) throw new Error(`${name} needs a duration between 1 and 366 days.`);

  const first = options[0];
  const fields = {
    pricingModel: SHIFT_PACKAGE,
    shiftHours: first.hours,
    shiftStartTime: first.startTime,
    shiftsPerDay: first.shiftsPerDay,
    ratePerShift: first.ratePerShift,
    discountType: discountValue ? discountType ?? 'PERCENTAGE' : null,
    discountValue: discountValue ? discountValue : null,
    longStayDiscounts: longStay,
    nurseDiscounts: nurseTiers,
    shiftOptions: options,
  };
  const price = Math.min(...options.map((o) => priceShiftPackage({ ...fields, durationDays: days }, { option: o }).finalPrice));
  return { ...fields, price };
}
