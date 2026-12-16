import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router-dom';
import Sidebar from '#/components/layout/Sidebar';
import PrayerTimesTable from '#/components/features/PrayerTimesTable';
import EditPrayerTimeModal from '#/components/features/EditPrayerTimeModal';
import CsvImportModal from '#/components/features/CsvImportModal';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '#/components/ui/dialog';
import { Input } from '#/components/ui/input';
import { Label } from '#/components/ui/label';
import { Button } from '#/components/ui/button';
import {
  fetchPrayerTimes,
  fetchMasjidboxPrayerTimesYear,
  syncMasjidboxPrayerTimesYear,
  bulkUpdatePrayerTimes,
  updatePrayerTime,
} from '#/lib/api';
import {
  PrayerTime,
  HijriCalendarEntry,
  PrayerTimeUpdate,
  HijriMonthOverride,
} from '#/types';
import { toast } from 'sonner';
import {
  Loader2, AlertCircle, RefreshCw,
  ChevronDown, Minus, Plus, CalendarCheck, Upload, CalendarDays, Moon, Download, Database, CheckCircle2, XCircle, Zap, Star, SlidersHorizontal, MoreHorizontal,
} from 'lucide-react';
import { isBST } from '#/lib/dateUtils';
import { supabaseAdmin } from '#/lib/supabase';
import { isMasjidSettingsMissingError, markMasjidSettingsMissing, shouldSkipMasjidSettingsRequests } from '#/lib/masjidSettingsCompat';
import React from 'react';
import EidTimesModal, { fetchEidPrayers, EidPrayer } from '#/components/features/EidTimesModal';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu';
import { usePermissions } from '#/hooks/usePermissions';
import { logActivity, useAuth } from '#/hooks/useAuth';

async function runExternalSql(sql: string): Promise<{ ok: boolean; error?: string }> {
  void sql;
  return {
    ok: false,
    error: 'Automatic SQL migration is disabled in the client. Run the SQL manually in Supabase dashboard.',
  };
}

// â”€â”€â”€ Schema migration: ensure hijri_calendar has all required columns â”€â”€â”€â”€â”€â”€â”€â”€â”€

let schemaMigrated = false; // run once per session

async function ensureHijriCalendarSchema(): Promise<{ ok: boolean; message: string }> {
  if (schemaMigrated) return { ok: true, message: 'Already checked' };

  // Step 1: probe the table â€” try a SELECT to see what columns exist
  const { data: probe, error: probeErr } = await supabaseAdmin
    .from('hijri_calendar')
    .select('*')
    .limit(1);

  console.log('[hijri_calendar] Schema probe:', { probe, probeErr });

  if (probeErr) {
    const msg = probeErr.message ?? '';
    // Table doesn't exist at all â€” we can't create it via supabaseAdmin (no DDL)
    if (msg.includes('does not exist') || msg.includes('relation')) {
      return {
        ok: false,
        message: 'Table hijri_calendar does not exist. Run the SQL setup in your Supabase dashboard.',
      };
    }
    // Column missing â€” need ALTER TABLE
    if (msg.includes('column') || msg.includes('schema cache')) {
      console.warn('[hijri_calendar] Column missing, attempting to probe columns via empty insert...');
    }
  }

  // Step 2: detect which columns are present by attempting a minimal INSERT and observing errors
  const testEntry = {
    gregorian_year: 1900,
    gregorian_month: 1,
    gregorian_day: 1,
    gregorian_date: '01/01/1900',
    hijri_date: '__schema_test__',
  };

  const { error: insertErr } = await supabaseAdmin
    .from('hijri_calendar')
    .upsert(testEntry, { onConflict: 'gregorian_year,gregorian_month,gregorian_day' })
    .select();

  if (!insertErr) {
    // Clean up the test row
    await supabaseAdmin
      .from('hijri_calendar')
      .delete()
      .eq('gregorian_year', 1900)
      .eq('gregorian_month', 1)
      .eq('gregorian_day', 1);
    schemaMigrated = true;
    console.log('[hijri_calendar] âœ“ Schema OK â€” all columns present');
    return { ok: true, message: 'Schema OK' };
  }

  const errMsg = insertErr.message ?? '';
  console.error('[hijri_calendar] Insert test failed:', errMsg);

  // Identify missing columns from the error message
  const missingCols: string[] = [];
  if (errMsg.includes('gregorian_year'))  missingCols.push('gregorian_year');
  if (errMsg.includes('gregorian_month')) missingCols.push('gregorian_month');
  if (errMsg.includes('gregorian_day'))   missingCols.push('gregorian_day');
  if (errMsg.includes('gregorian_date'))  missingCols.push('gregorian_date');
  if (errMsg.includes('hijri_date'))      missingCols.push('hijri_date');

  return {
    ok: false,
    message: missingCols.length > 0
      ? `Missing columns: ${missingCols.join(', ')}. Run the SQL fix in your Supabase dashboard.`
      : `Schema error: ${errMsg}`,
  };
}

// â”€â”€â”€ Aladhan API â€” accurate Hijri dates, API only â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

/**
 * Fetch a SINGLE day's Hijri date (used for EditPrayerTimeModal).
 * Uses gToH endpoint + day-shift trick for offset.
 */
async function fetchHijriFromApi(
  year: number,
  month: number,
  day: number,
  offset = 0,
): Promise<{ hijri: string; gregorian: string }> {
  const shifted = new Date(year, month - 1, day + offset);
  const gDay    = String(shifted.getDate()).padStart(2, '0');
  const gMonth  = String(shifted.getMonth() + 1).padStart(2, '0');
  const gYear   = shifted.getFullYear();
  const dateStr = `${gDay}-${gMonth}-${gYear}`;

  const res = await fetch(`https://api.aladhan.com/v1/gToH/${dateStr}`);
  if (!res.ok) throw new Error(`Aladhan API ${res.status}: ${res.statusText}`);

  const json = await res.json();
  const h = json?.data?.hijri;
  if (!h) throw new Error('Aladhan API: unexpected response structure');

  const origDay   = String(day).padStart(2, '0');
  const origMonth = String(month).padStart(2, '0');

  return {
    hijri:     `${parseInt(h.day, 10)} ${h.month.en} ${h.year} AH`,
    gregorian: `${year}-${origMonth}-${origDay}`,
  };
}

/**
 * Fetch ALL days in a month from Aladhan's gToHCalendar endpoint.
 * Applies offset in-app by shifting Gregorian day lookup, because API adjustment
 * responses are inconsistent for some dates/endpoints.
 * Returns Map<day, { hijri, gregorian }>.
 */
async function fetchHijriMonthFromApi(
  year: number,
  month: number,
  offset = 0,
): Promise<Map<number, { hijri: string; gregorian: string }>> {
  const fetchMonthRaw = async (y: number, m: number) => {
    const url = `https://api.aladhan.com/v1/gToHCalendar/${m}/${y}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Aladhan API ${res.status}: ${res.statusText}`);
    const json = await res.json();
    if (!Array.isArray(json?.data)) throw new Error('Aladhan calendar API: unexpected response');
    return json.data as Array<{ gregorian?: { day?: string; month?: { number?: number }; year?: string }; hijri?: { day?: string; month?: { en?: string }; year?: string } }>;
  };

  const currentDate = new Date(year, month - 1, 1);
  const prevDate = new Date(year, month - 2, 1);
  const nextDate = new Date(year, month, 1);

  const [prevRaw, currentRaw, nextRaw] = await Promise.all([
    fetchMonthRaw(prevDate.getFullYear(), prevDate.getMonth() + 1),
    fetchMonthRaw(currentDate.getFullYear(), currentDate.getMonth() + 1),
    fetchMonthRaw(nextDate.getFullYear(), nextDate.getMonth() + 1),
  ]);

  const byGregorian = new Map<string, { hijri: string }>();
  const ingest = (rows: Array<{ gregorian?: { day?: string; month?: { number?: number }; year?: string }; hijri?: { day?: string; month?: { en?: string }; year?: string } }>) => {
    rows.forEach((entry) => {
      const gYear = parseInt(entry?.gregorian?.year ?? '0', 10);
      const gMonth = entry?.gregorian?.month?.number ?? 0;
      const gDay = parseInt(entry?.gregorian?.day ?? '0', 10);
      const h = entry?.hijri;
      if (!gYear || !gMonth || !gDay || !h?.day || !h?.year || !h?.month?.en) return;
      const key = `${gYear}-${String(gMonth).padStart(2, '0')}-${String(gDay).padStart(2, '0')}`;
      byGregorian.set(key, {
        hijri: `${parseInt(h.day, 10)} ${h.month.en} ${h.year} AH`,
      });
    });
  };

  ingest(prevRaw);
  ingest(currentRaw);
  ingest(nextRaw);

  const map = new Map<number, { hijri: string; gregorian: string }>();
  const lastDay = new Date(year, month, 0).getDate();
  for (let day = 1; day <= lastDay; day++) {
    const original = new Date(year, month - 1, day);
    const shifted = new Date(year, month - 1, day + offset);
    const shiftedKey = `${shifted.getFullYear()}-${String(shifted.getMonth() + 1).padStart(2, '0')}-${String(shifted.getDate()).padStart(2, '0')}`;
    const match = byGregorian.get(shiftedKey);
    if (!match) continue;

    map.set(day, {
      hijri: match.hijri,
      gregorian: `${original.getFullYear()}-${String(original.getMonth() + 1).padStart(2, '0')}-${String(original.getDate()).padStart(2, '0')}`,
    });
  }

  console.log(`[Aladhan Calendar âœ“] ${year}-${month} offset=${offset}: ${map.size} days (app-shift)`);
  return map;
}

const HIJRI_MONTHS_CANONICAL = [
  'Muharram',
  'Safar',
  'Rabi al-Awwal',
  'Rabi al-Thani',
  'Jumada al-Awwal',
  'Jumada al-Thani',
  'Rajab',
  "Sha'ban",
  'Ramadan',
  'Shawwal',
  "Dhu al-Qi'dah",
  'Dhu al-Hijjah',
] as const;

const HIJRI_MONTH_ALIAS_TO_INDEX: Record<string, number> = {
  muharram: 1,
  muharam: 1,
  muhraam: 1,
  muhraama: 1,
  moharram: 1,
  safar: 2,
  rabialawwal: 3,
  rabialthani: 4,
  rabiulawwal: 3,
  rabiulthani: 4,
  rabialakhir: 4,
  rabiulakhir: 4,
  jumadaalawwal: 5,
  jumadaalula: 5,
  jumadaula: 5,
  jumadaalulaa: 5,
  jumadaalthani: 6,
  jumadaalthania: 6,
  jumadaalakhira: 6,
  jumadaalakhirah: 6,
  jumadaakhira: 6,
  jumadaakhirah: 6,
  rajab: 7,
  shaban: 8,
  shaaban: 8,
  ramadan: 9,
  shawwal: 10,
  dhualqidah: 11,
  dhulqidah: 11,
  dhualqadah: 11,
  dhulqadah: 11,
  dhulqaadah: 11,
  dhualqaadah: 11,
  dhualhijjah: 12,
  dhulhijjah: 12,
};

type HijriParts = {
  day: number;
  month: number;
  year: number;
};

function normalizeHijriMonthKey(raw: string): string {
  // Convert accented month names (e.g., "ShawwÄl") to ASCII before key matching.
  return raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function parseHijriDate(raw: string): HijriParts | null {
  const trimmed = (raw ?? '')
    .replace(/([AB])\.?\s*H\.?/gi, (_match, era: string) => `${era.toUpperCase()}H`)
    .trim();
  const match = trimmed.match(/^(\d{1,2})\s+(.+?)\s+(\d{1,4})\s*[AB]H\b\.?$/i);
  if (!match) return null;

  const day = parseInt(match[1], 10);
  const year = parseInt(match[3], 10);
  const monthKey = normalizeHijriMonthKey(match[2]);
  const month = HIJRI_MONTH_ALIAS_TO_INDEX[monthKey];

  if (!day || !year || !month || day < 1 || day > 30) return null;
  return { day, month, year };
}

function formatHijriDate(parts: HijriParts): string {
  const monthName = HIJRI_MONTHS_CANONICAL[parts.month - 1] ?? '';
  return `${parts.day} ${monthName} ${parts.year} AH`;
}

function parseUtcDateParts(raw: string | null | undefined): { year: number; month: number; day: number; iso: string } | null {
  if (!raw) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;

  const year = parsed.getUTCFullYear();
  const month = parsed.getUTCMonth() + 1;
  const day = parsed.getUTCDate();
  return {
    year,
    month,
    day,
    iso: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
  };
}

const TEXT_MONTH_TO_NUMBER: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

function buildDateParts(year: number, month: number, day: number): { year: number; month: number; day: number; iso: string } | null {
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return null;
  if (year < 1900 || year > 2200 || month < 1 || month > 12 || day < 1 || day > 31) return null;

  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year
    || parsed.getUTCMonth() + 1 !== month
    || parsed.getUTCDate() !== day
  ) {
    return null;
  }

  return {
    year,
    month,
    day,
    iso: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
  };
}

function parseDatePartsFromText(
  raw: string | null | undefined,
  options?: { defaultYear?: number; defaultMonth?: number },
): { year: number; month: number; day: number; iso: string } | null {
  const text = (raw ?? '').trim();
  if (!text) return null;

  const defaultYear = options?.defaultYear;
  const defaultMonth = options?.defaultMonth;

  const isoMatch = text.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
  if (isoMatch) {
    return buildDateParts(
      parseInt(isoMatch[1], 10),
      parseInt(isoMatch[2], 10),
      parseInt(isoMatch[3], 10),
    );
  }

  const dmyMatch = text.match(/\b(\d{1,2})[/-](\d{1,2})[/-](\d{4})\b/);
  if (dmyMatch) {
    return buildDateParts(
      parseInt(dmyMatch[3], 10),
      parseInt(dmyMatch[2], 10),
      parseInt(dmyMatch[1], 10),
    );
  }

  const dayMonthYearMatch = text.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?\s*,?\s*(\d{4})\b/i);
  if (dayMonthYearMatch) {
    const monthKey = dayMonthYearMatch[2].toLowerCase().replace(/\./g, '');
    const month = TEXT_MONTH_TO_NUMBER[monthKey];
    if (month) {
      return buildDateParts(
        parseInt(dayMonthYearMatch[3], 10),
        month,
        parseInt(dayMonthYearMatch[1], 10),
      );
    }
  }

  const monthDayYearMatch = text.match(/\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?\s*,?\s*(\d{4})\b/i);
  if (monthDayYearMatch) {
    const monthKey = monthDayYearMatch[1].toLowerCase().replace(/\./g, '');
    const month = TEXT_MONTH_TO_NUMBER[monthKey];
    if (month) {
      return buildDateParts(
        parseInt(monthDayYearMatch[3], 10),
        month,
        parseInt(monthDayYearMatch[2], 10),
      );
    }
  }

  if (defaultYear) {
    const dayMonthMatch = text.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\b/i);
    if (dayMonthMatch) {
      const monthKey = dayMonthMatch[2].toLowerCase().replace(/\./g, '');
      const month = TEXT_MONTH_TO_NUMBER[monthKey];
      if (month) {
        return buildDateParts(defaultYear, month, parseInt(dayMonthMatch[1], 10));
      }
    }

    const monthDayMatch = text.match(/\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/i);
    if (monthDayMatch) {
      const monthKey = monthDayMatch[1].toLowerCase().replace(/\./g, '');
      const month = TEXT_MONTH_TO_NUMBER[monthKey];
      if (month) {
        return buildDateParts(defaultYear, month, parseInt(monthDayMatch[2], 10));
      }
    }

    const slashNoYear = text.match(/\b(\d{1,2})[/-](\d{1,2})\b/);
    if (slashNoYear) {
      return buildDateParts(defaultYear, parseInt(slashNoYear[2], 10), parseInt(slashNoYear[1], 10));
    }

    if (defaultMonth) {
      const looksLikeTimeOnly = /\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/i.test(text) || /\b\d{1,2}:\d{2}\b/.test(text);
      if (!looksLikeTimeOnly) {
        const dayOnly = text.match(/\b(\d{1,2})(?:st|nd|rd|th)?\b/);
        if (dayOnly) {
          return buildDateParts(defaultYear, defaultMonth, parseInt(dayOnly[1], 10));
        }
      }
    }
  }

  return null;
}

function compareHijriMonth(aYear: number, aMonth: number, bYear: number, bMonth: number): number {
  if (aYear !== bYear) return aYear - bYear;
  return aMonth - bMonth;
}

function getMonthLength(
  year: number,
  month: number,
  overrides: Map<string, 29 | 30>,
): 29 | 30 {
  return overrides.get(`${year}-${month}`) ?? 30;
}

function shiftHijriByDays(
  parts: HijriParts,
  deltaDays: number,
  overrides: Map<string, 29 | 30>,
): HijriParts {
  if (deltaDays === 0) return parts;

  let day = parts.day;
  let month = parts.month;
  let year = parts.year;
  let remaining = deltaDays;

  while (remaining > 0) {
    const len = getMonthLength(year, month, overrides);
    if (day < len) {
      day += 1;
      remaining -= 1;
      continue;
    }
    day = 1;
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
    remaining -= 1;
  }

  while (remaining < 0) {
    if (day > 1) {
      day -= 1;
      remaining += 1;
      continue;
    }
    month -= 1;
    if (month < 1) {
      month = 12;
      year -= 1;
    }
    day = getMonthLength(year, month, overrides);
    remaining += 1;
  }

  return { day, month, year };
}

function computeCascadeShift(
  parts: HijriParts,
  overrides: Map<string, 29 | 30>,
): number {
  let shift = 0;

  overrides.forEach((days, key) => {
    const [yRaw, mRaw] = key.split('-');
    const y = parseInt(yRaw, 10);
    const m = parseInt(mRaw, 10);
    if (!y || !m) return;

    if (compareHijriMonth(y, m, parts.year, parts.month) < 0) {
      shift += days - 30;
    }
  });

  return shift;
}

function applyMonthLengthOverrides(
  monthMap: Map<number, { hijri: string; gregorian: string }>,
  overrides: Map<string, 29 | 30>,
): Map<number, { hijri: string; gregorian: string }> {
  if (overrides.size === 0) return monthMap;

  const out = new Map<number, { hijri: string; gregorian: string }>();

  const sortedDays = Array.from(monthMap.keys()).sort((a, b) => a - b);
  let prevAdjusted: HijriParts | null = null;
  let prevGregorianDay: number | null = null;

  for (const day of sortedDays) {
    const entry = monthMap.get(day);
    if (!entry) continue;

    const parsed = parseHijriDate(entry.hijri);

    if (!prevAdjusted) {
      if (!parsed) {
        out.set(day, entry);
        continue;
      }
      const initialShift = computeCascadeShift(parsed, overrides);
      const adjusted = shiftHijriByDays(parsed, initialShift, overrides);
      out.set(day, { ...entry, hijri: formatHijriDate(adjusted) });
      prevAdjusted = adjusted;
      prevGregorianDay = day;
      continue;
    }

    const gap = prevGregorianDay == null ? 1 : Math.max(1, day - prevGregorianDay);
    const adjusted = shiftHijriByDays(prevAdjusted, gap, overrides);
    out.set(day, { ...entry, hijri: formatHijriDate(adjusted) });
    prevAdjusted = adjusted;
    prevGregorianDay = day;
  }

  return out;
}

// â”€â”€â”€ Hijri Calendar DB helpers â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

async function fetchHijriCalendarMonth(
  year: number,
  month: number,
): Promise<Map<number, HijriCalendarEntry>> {
  const { data, error } = await supabaseAdmin
    .from('hijri_calendar')
    .select('*')
    .eq('gregorian_year', year)
    .eq('gregorian_month', month);

  if (error) {
    console.error('[hijri_calendar] Fetch error:', error.message);
    return new Map();
  }

  const map = new Map<number, HijriCalendarEntry>();
  for (const row of (data ?? [])) {
    map.set(row.gregorian_day as number, row as HijriCalendarEntry);
  }
  console.log(`[hijri_calendar] Loaded ${map.size} entries for ${year}-${month}`);
  return map;
}

async function upsertHijriCalendarEntries(
  entries: Omit<HijriCalendarEntry, 'id' | 'created_at' | 'updated_at'>[],
): Promise<{ saved: number; errors: string[] }> {
  const errors: string[] = [];
  let saved = 0;

  for (const entry of entries) {
    const payload = {
      gregorian_year:  entry.gregorian_year,
      gregorian_month: entry.gregorian_month,
      gregorian_day:   entry.gregorian_day,
      gregorian_date:  entry.gregorian_date,
      hijri_date:      entry.hijri_date,
      updated_at:      new Date().toISOString(),
    };

    const { error } = await supabaseAdmin
      .from('hijri_calendar')
      .upsert(payload, { onConflict: 'gregorian_year,gregorian_month,gregorian_day' });

    if (error) {
      errors.push(`Day ${entry.gregorian_day}: ${error.message}`);
      console.error(`[hijri_calendar âœ—] Day ${entry.gregorian_day}:`, error.message);
    } else {
      saved++;
      console.log(`[hijri_calendar âœ“] Day ${entry.gregorian_day}: ${entry.gregorian_date} â†’ ${entry.hijri_date}`);
    }
  }

  return { saved, errors };
}

async function fetchAllMonthOverrides(): Promise<{ map: Map<string, 29 | 30>; error: string | null }> {
  try {
    const { data, error } = await supabaseAdmin
      .from('hijri_month_overrides')
      .select('hijri_year,hijri_month,days_in_month');

    if (error) {
      console.error('[hijri_month_overrides] Fetch error:', error.message);
      return { map: new Map(), error: error.message ?? 'Unknown error' };
    }

    const map = new Map<string, 29 | 30>();
    for (const row of (data ?? []) as HijriMonthOverride[]) {
      const y = Number(row.hijri_year);
      const m = Number(row.hijri_month);
      const d = Number(row.days_in_month);
      if (!y || !m || (d !== 29 && d !== 30)) continue;
      map.set(`${y}-${m}`, d);
    }
    return { map, error: null };
  } catch (e) {
    console.error('[hijri_month_overrides] Unexpected fetch error:', e);
    return { map: new Map(), error: String(e) };
  }
}

async function saveMonthOverridesForYear(
  hijriYear: number,
  overrides: Map<string, 29 | 30>,
): Promise<{ ok: boolean; message?: string }> {
  try {
    const { data: existingRows, error: existingErr } = await supabaseAdmin
      .from('hijri_month_overrides')
      .select('hijri_month')
      .eq('hijri_year', hijriYear);

    if (existingErr) {
      return { ok: false, message: existingErr.message };
    }

    const rowsToUpsert: Array<{ hijri_year: number; hijri_month: number; days_in_month: 29 | 30; updated_at: string }> = [];
    for (let m = 1; m <= 12; m++) {
      const key = `${hijriYear}-${m}`;
      const days = overrides.get(key);
      if (!days || days === 30) continue;
      rowsToUpsert.push({
        hijri_year: hijriYear,
        hijri_month: m,
        days_in_month: days,
        updated_at: new Date().toISOString(),
      });
    }

    if (rowsToUpsert.length > 0) {
      const { error: upsertErr } = await supabaseAdmin
        .from('hijri_month_overrides')
        .upsert(rowsToUpsert, { onConflict: 'hijri_year,hijri_month' });
      if (upsertErr) return { ok: false, message: upsertErr.message };
    }

    const existingMonths = new Set<number>((existingRows ?? []).map((r: { hijri_month: number }) => Number(r.hijri_month)).filter(Boolean));
    const wantedMonths = new Set<number>(rowsToUpsert.map((r) => r.hijri_month));
    const monthsToDelete = Array.from(existingMonths).filter((m) => !wantedMonths.has(m));

    if (monthsToDelete.length > 0) {
      const { error: deleteErr } = await supabaseAdmin
        .from('hijri_month_overrides')
        .delete()
        .eq('hijri_year', hijriYear)
        .in('hijri_month', monthsToDelete);
      if (deleteErr) return { ok: false, message: deleteErr.message };
    }

    return { ok: true };
  } catch (e) {
    return { ok: false, message: String(e) };
  }
}

// â”€â”€â”€ Hijri offset DB helpers â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

async function saveOffsetToDb(n: number): Promise<{ ok: boolean }> {
  if (shouldSkipMasjidSettingsRequests()) return { ok: false };

  try {
    const nowIso = new Date().toISOString();
    const payload = {
      key: 'hijri_offset',
      value: String(n),
      label: 'Hijri Date Offset',
      category: 'preferences',
      updated_at: nowIso,
    };

    const { data: existingRows, error: existingErr } = await supabaseAdmin
      .from('masjid_settings')
      .select('id')
      .eq('key', 'hijri_offset')
      .order('updated_at', { ascending: false })
      .limit(1);

    if (existingErr) {
      if (isMasjidSettingsMissingError(existingErr)) {
        markMasjidSettingsMissing();
        return { ok: false };
      }
      console.error('[HijriOffset] Existing row check failed:', existingErr.message);
      return { ok: false };
    }

    if (existingRows && existingRows.length > 0) {
      const { error: updateErr } = await supabaseAdmin
        .from('masjid_settings')
        .update(payload)
        .eq('id', existingRows[0].id);
      if (updateErr) {
        if (isMasjidSettingsMissingError(updateErr)) {
          markMasjidSettingsMissing();
          return { ok: false };
        }
        console.error('[HijriOffset] DB update failed:', updateErr.message);
        return { ok: false };
      }
    } else {
      const { error: insertErr } = await supabaseAdmin
        .from('masjid_settings')
        .insert(payload);
      if (insertErr) {
        if (isMasjidSettingsMissingError(insertErr)) {
          markMasjidSettingsMissing();
          return { ok: false };
        }
        console.error('[HijriOffset] DB insert failed:', insertErr.message);
        return { ok: false };
      }
    }

    console.log('[HijriOffset] Saved to DB:', n);
    return { ok: true };
  } catch (e) {
    console.error('[HijriOffset] DB save error:', e);
    return { ok: false };
  }
}

async function loadOffsetFromDb(): Promise<number> {
  if (shouldSkipMasjidSettingsRequests()) return 0;

  try {
    const { data, error } = await supabaseAdmin
      .from('masjid_settings')
      .select('value,updated_at')
      .eq('key', 'hijri_offset')
      .order('updated_at', { ascending: false })
      .limit(20);

    if (error && isMasjidSettingsMissingError(error)) {
      markMasjidSettingsMissing();
      return 0;
    }

    if (!error && Array.isArray(data) && data.length > 0) {
      for (const row of data) {
        const n = parseInt(String(row?.value ?? ''), 10);
        if (!isNaN(n)) return Math.max(-30, Math.min(30, n));
      }
    }
  } catch { /* ignore */ }
  return 0;
}

const HIJRI_OFFSET_STORAGE_KEY = 'prayer-times:hijri-offset';

function readOffsetFromStorage(): number | null {
  try {
    if (typeof window === 'undefined') return null;
    const raw = window.localStorage.getItem(HIJRI_OFFSET_STORAGE_KEY);
    if (raw == null) return null;
    const n = parseInt(raw, 10);
    if (isNaN(n)) return null;
    return Math.max(-30, Math.min(30, n));
  } catch {
    return null;
  }
}

function writeOffsetToStorage(n: number): void {
  try {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(HIJRI_OFFSET_STORAGE_KEY, String(Math.max(-30, Math.min(30, n))));
  } catch {
    // Ignore storage errors (private mode, quota, etc.)
  }
}

// â”€â”€â”€ Constants â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

const MONTHS_SHORT  = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const MONTHS_FULL   = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const CURRENT_YEAR  = new Date().getFullYear();
const CURRENT_MONTH = new Date().getMonth() + 1;
const AUTO_FILL_FUTURE_YEARS_AHEAD = 100;

function monthIsBST(year: number, month: number): boolean { return isBST(year, month, 15); }
function fridayCount(year: number, month: number): number {
  const lastDay = new Date(year, month, 0).getDate();
  let count = 0;
  for (let d = 1; d <= lastDay; d++) if (new Date(year, month - 1, d).getDay() === 5) count++;
  return count;
}

// â”€â”€â”€ SQL setup banner â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

const SQL_SETUP = `-- Run this in your Supabase SQL Editor (lhaqqqatdztuijgdfdcf):
-- Step 1: Create table if it doesn't exist
create table if not exists public.hijri_calendar (
  id uuid primary key default gen_random_uuid(),
  gregorian_year  integer not null,
  gregorian_month integer not null,
  gregorian_day   integer not null,
  gregorian_date  text,
  hijri_date      text not null,
  created_at      timestamptz default now(),
  updated_at      timestamptz default now(),
  unique (gregorian_year, gregorian_month, gregorian_day)
);

-- Step 2: Add missing columns if table already exists with different schema
alter table public.hijri_calendar add column if not exists gregorian_year  integer;
alter table public.hijri_calendar add column if not exists gregorian_month integer;
alter table public.hijri_calendar add column if not exists gregorian_day   integer;
alter table public.hijri_calendar add column if not exists gregorian_date  text;
alter table public.hijri_calendar add column if not exists hijri_date      text;
alter table public.hijri_calendar add column if not exists updated_at      timestamptz default now();

-- Step 3: Add unique constraint (ignore error if already exists)
alter table public.hijri_calendar
  add constraint if not exists hijri_calendar_unique_day
  unique (gregorian_year, gregorian_month, gregorian_day);

-- Step 4: Enable RLS
alter table public.hijri_calendar enable row level security;

drop policy if exists "anon_select_hijri_calendar" on public.hijri_calendar;
create policy "anon_select_hijri_calendar"
  on public.hijri_calendar for select to anon using (true);

drop policy if exists "auth_all_hijri_calendar" on public.hijri_calendar;
create policy "auth_all_hijri_calendar"
  on public.hijri_calendar for all to authenticated using (true) with check (true);

drop policy if exists "service_all_hijri_calendar" on public.hijri_calendar;
create policy "service_all_hijri_calendar"
  on public.hijri_calendar for all to service_role using (true) with check (true);`;

const MONTH_OVERRIDES_SQL_SETUP = `-- Run this in your Supabase SQL Editor (lhaqqqatdztuijgdfdcf):
create table if not exists public.hijri_month_overrides (
  id uuid primary key default gen_random_uuid(),
  hijri_year integer not null,
  hijri_month integer not null,
  days_in_month integer not null check (days_in_month in (29, 30)),
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  unique (hijri_year, hijri_month),
  check (hijri_month between 1 and 12)
);

alter table public.hijri_month_overrides enable row level security;

drop policy if exists "anon_select_hijri_month_overrides" on public.hijri_month_overrides;
create policy "anon_select_hijri_month_overrides"
  on public.hijri_month_overrides for select to anon using (true);

drop policy if exists "auth_all_hijri_month_overrides" on public.hijri_month_overrides;
create policy "auth_all_hijri_month_overrides"
  on public.hijri_month_overrides for all to authenticated using (true) with check (true);

drop policy if exists "service_all_hijri_month_overrides" on public.hijri_month_overrides;
create policy "service_all_hijri_month_overrides"
  on public.hijri_month_overrides for all to service_role using (true) with check (true);`;

function isMonthOverridesSchemaError(message: string | null | undefined): boolean {
  const msg = (message ?? '').toLowerCase();
  return (
    msg.includes("could not find the table 'public.hijri_month_overrides' in the schema cache") ||
    msg.includes('relation "public.hijri_month_overrides" does not exist') ||
    msg.includes('relation "hijri_month_overrides" does not exist') ||
    msg.includes('table "hijri_month_overrides" does not exist')
  );
}

const DbSetupBanner = ({ onDismiss }: { onDismiss: () => void }) => {
  const [copied, setCopied] = useState(false);

  const copy = () => {
    navigator.clipboard.writeText(SQL_SETUP).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  return (
    <div className="mx-2 sm:mx-0 mb-4 rounded-xl border border-red-200 bg-red-50 p-4">
      <div className="flex items-start gap-3">
        <Database size={16} className="text-red-600 mt-0.5 shrink-0" />
        <div className="flex-1 min-w-0">
          <p className="text-sm font-bold text-red-700">hijri_calendar table needs setup</p>
          <p className="text-xs text-red-600 mt-1">
            The table is missing required columns. Copy and run this SQL in your{' '}
            <strong>Supabase dashboard â†’ SQL Editor</strong> (project: lhaqqqatdztuijgdfdcf):
          </p>
          <pre className="mt-2 p-3 bg-white border border-red-200 rounded-lg text-[10px] font-mono text-slate-700 overflow-x-auto max-h-48 whitespace-pre-wrap leading-relaxed">
            {SQL_SETUP}
          </pre>
          <div className="flex items-center gap-2 mt-2">
            <button
              onClick={copy}
              className="text-xs font-semibold px-3 py-1.5 rounded-lg bg-red-600 text-white hover:bg-red-700 transition-colors"
            >
              {copied ? 'âœ“ Copied!' : 'Copy SQL'}
            </button>
            <button
              onClick={onDismiss}
              className="text-xs font-medium text-red-500 hover:text-red-700 transition-colors"
            >
              Dismiss (after running SQL)
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

// â”€â”€â”€ Jumu'ah year modal â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

interface JumuahYearModalProps {
  open: boolean; onClose: () => void; year: number;
  queryClient: ReturnType<typeof useQueryClient>;
  onApplied?: (summary: { year: number; months: number[]; totalFridays: number }) => void;
}

const JumuahYearModal = ({ open, onClose, year, queryClient, onApplied }: JumuahYearModalProps) => {
  const [gmt1, setGmt1] = useState(''); const [gmt2, setGmt2] = useState('');
  const [bst1, setBst1] = useState(''); const [bst2, setBst2] = useState('');
  const [selectedMonths, setSelectedMonths] = useState<Set<number>>(() => new Set([1,2,3,4,5,6,7,8,9,10,11,12]));
  const [saving, setSaving] = useState(false); const [progress, setProgress] = useState('');

  const toggleMonth = (m: number) => setSelectedMonths((prev) => { const next = new Set(prev); if (next.has(m)) next.delete(m); else next.add(m); return next; });
  const toggleAll = () => selectedMonths.size === 12 ? setSelectedMonths(new Set()) : setSelectedMonths(new Set([1,2,3,4,5,6,7,8,9,10,11,12]));

  const handleApply = async () => {
    if (selectedMonths.size === 0) { toast.error('Select at least one month.'); return; }
    const gmtPayload = { jumu_ah_1: gmt1.trim() || null, jumu_ah_2: gmt2.trim() || null };
    const bstPayload = { jumu_ah_1: bst1.trim() || null, jumu_ah_2: bst2.trim() || null };
    if (!gmt1.trim() && !gmt2.trim() && !bst1.trim() && !bst2.trim()) { toast.error("Enter at least one Jumu'ah time."); return; }
    setSaving(true);
    let totalFridays = 0; const failedMonths: number[] = [];
    for (const month of Array.from(selectedMonths).sort((a, b) => a - b)) {
      const bst = monthIsBST(year, month);
      const payload = bst ? bstPayload : gmtPayload;
      if (!payload.jumu_ah_1 && !payload.jumu_ah_2) continue;
      setProgress(`Updating ${MONTHS_SHORT[month - 1]}â€¦`);
      try {
        let rows = queryClient.getQueryData<PrayerTime[]>(['prayer_times', month]);
        if (!rows) { rows = await fetchPrayerTimes(month); queryClient.setQueryData(['prayer_times', month], rows); }
        const fridays = rows.filter((r) => new Date(year, month - 1, r.day).getDay() === 5);
        if (fridays.length === 0) continue;
        const updated = await bulkUpdatePrayerTimes(fridays.map((r) => r.id), payload);
        totalFridays += fridays.length;
        queryClient.setQueryData<PrayerTime[]>(['prayer_times', month], (old) => {
          if (!old) return old;
          const map = new Map(updated.map((r) => [r.id, r]));
          return old.map((r) => map.get(r.id) ?? r);
        });
      } catch { failedMonths.push(month); }
    }
    setSaving(false); setProgress('');
    if (failedMonths.length > 0) toast.error(`Failed for: ${failedMonths.map((m) => MONTHS_SHORT[m - 1]).join(', ')}`);
    else {
      toast.success(`Jumu'ah times set for ${totalFridays} Fridays across ${selectedMonths.size} months in ${year}.`);
      onApplied?.({ year, months: Array.from(selectedMonths).sort((a, b) => a - b), totalFridays });
      onClose();
    }
  };

  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent className="w-[calc(100vw-2rem)] sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="text-base font-bold flex items-center gap-2">
            <CalendarCheck size={16} className="text-[hsl(142_60%_35%)]" />
            Set Jumu'ah Times â€” {year}
          </DialogTitle>
          <p className="text-xs text-muted-foreground pt-1">Set separate times for GMT (winter) and BST (summer) months.</p>
        </DialogHeader>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 space-y-3">
            <div className="flex items-center gap-2">
              <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-slate-200 text-slate-700 uppercase">GMT</span>
              <span className="text-xs text-slate-500">Nov â€“ Mar</span>
            </div>
            <div className="space-y-2">
              <div><Label className="text-xs text-slate-600">Jumu'ah 1</Label><Input value={gmt1} onChange={(e) => setGmt1(e.target.value)} placeholder="12:45" className="font-mono text-sm h-8 mt-1 bg-white" /></div>
              <div><Label className="text-xs text-slate-600">Jumu'ah 2</Label><Input value={gmt2} onChange={(e) => setGmt2(e.target.value)} placeholder="13:30" className="font-mono text-sm h-8 mt-1 bg-white" /></div>
            </div>
          </div>
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 space-y-3">
            <div className="flex items-center gap-2">
              <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-200 text-emerald-800 uppercase">BST</span>
              <span className="text-xs text-emerald-600">Apr â€“ Oct</span>
            </div>
            <div className="space-y-2">
              <div><Label className="text-xs text-emerald-700">Jumu'ah 1</Label><Input value={bst1} onChange={(e) => setBst1(e.target.value)} placeholder="13:30" className="font-mono text-sm h-8 mt-1 bg-white" /></div>
              <div><Label className="text-xs text-emerald-700">Jumu'ah 2</Label><Input value={bst2} onChange={(e) => setBst2(e.target.value)} placeholder="14:30" className="font-mono text-sm h-8 mt-1 bg-white" /></div>
            </div>
          </div>
        </div>
        <div>
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Apply to months</span>
            <button onClick={toggleAll} className="text-xs text-[hsl(142_60%_35%)] hover:underline font-medium">{selectedMonths.size === 12 ? 'Deselect all' : 'Select all'}</button>
          </div>
          <div className="grid grid-cols-3 sm:grid-cols-6 gap-1.5">
            {MONTHS_SHORT.map((abbr, i) => {
              const month = i + 1; const bst = monthIsBST(year, month); const isMixed = month === 3 || month === 10;
              const selected = selectedMonths.has(month); const fridays = fridayCount(year, month);
              return (
                <button key={month} onClick={() => toggleMonth(month)} title={`${MONTHS_FULL[i]} - ${fridays}F`}
                  className={`relative flex flex-col items-center py-2 px-1 rounded-lg border text-xs font-medium transition-all ${selected ? bst ? 'border-emerald-400 bg-emerald-100 text-emerald-800' : 'border-slate-400 bg-slate-200 text-slate-800' : 'border-border bg-card text-muted-foreground opacity-50'}`}>
                  {isMixed && <span className="absolute -top-1 -right-1 text-[9px]">*</span>}
                  <span className="font-semibold">{abbr}</span>
                  <span className="text-[9px] mt-0.5">{fridays}F</span>
                  <span className={`text-[8px] font-bold mt-0.5 ${bst ? 'text-emerald-600' : 'text-slate-500'}`}>{isMixed ? '*' : bst ? 'BST' : 'GMT'}</span>
                </button>
              );
            })}
          </div>
        </div>
        {saving && progress && <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 size={13} className="animate-spin" />{progress}</div>}
        <DialogFooter className="gap-2 pt-1">
          <Button variant="outline" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button onClick={handleApply} disabled={saving || selectedMonths.size === 0} className="gap-2" style={{ background: 'hsl(var(--primary))', color: 'hsl(var(--primary-foreground))' }}>
            {saving ? <><Loader2 size={13} className="animate-spin" /> Applying...</> : <>Apply to {selectedMonths.size} Month{selectedMonths.size !== 1 ? 's' : ''}</>}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

interface HijriMonthLengthModalProps {
  open: boolean;
  onClose: () => void;
  hijriYear: number;
  setHijriYear: (year: number) => void;
  overrides: Map<string, 29 | 30>;
  onSetMonthDays: (month: number, days: 29 | 30) => void;
  onResetMonth: (month: number) => void;
  onSave: () => void;
  loading: boolean;
  saving: boolean;
  dirty: boolean;
  schemaError: string | null;
  onCopySetupSql: () => void;
  onRetrySchemaCheck: () => void;
}

const HijriMonthLengthModal = ({
  open,
  onClose,
  hijriYear,
  setHijriYear,
  overrides,
  onSetMonthDays,
  onResetMonth,
  onSave,
  loading,
  saving,
  dirty,
  schemaError,
  onCopySetupSql,
  onRetrySchemaCheck,
}: HijriMonthLengthModalProps) => {
  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent className="w-[calc(100vw-2rem)] sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="text-base font-bold flex items-center gap-2">
            <SlidersHorizontal size={16} className="text-[#7c3aed]" />
            Hijri Month Lengths (29/30)
          </DialogTitle>
          <p className="text-xs text-muted-foreground pt-1">
            Default is 30 days. Set a month to 29 to shift following Hijri months for that Hijri year.
          </p>
        </DialogHeader>

        <div className="flex items-center gap-2">
          <Label className="text-xs text-muted-foreground">Hijri Year</Label>
          <Input
            type="number"
            value={hijriYear}
            onChange={(e) => {
              const n = parseInt(e.target.value, 10);
              if (!isNaN(n) && n > 0) setHijriYear(n);
            }}
            className="h-8 w-28 font-mono text-sm"
          />
          <span className="text-[11px] text-muted-foreground">Apply settings per Hijri year and month.</span>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
          {HIJRI_MONTHS_CANONICAL.map((monthName, idx) => {
            const month = idx + 1;
            const key = `${hijriYear}-${month}`;
            const current = overrides.get(key) ?? 30;
            return (
              <div key={month} className="rounded-lg border border-[hsl(270_35%_85%)] bg-[hsl(270_40%_98%)] p-2.5 space-y-2">
                <div className="text-[11px] font-semibold text-[hsl(270_55%_35%)] leading-tight">{month}. {monthName}</div>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant={current === 29 ? 'default' : 'outline'}
                    onClick={() => onSetMonthDays(month, 29)}
                    className="h-7 px-2 text-[11px]"
                  >
                    29
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={current === 30 ? 'default' : 'outline'}
                    onClick={() => onSetMonthDays(month, 30)}
                    className="h-7 px-2 text-[11px]"
                  >
                    30
                  </Button>
                  <button
                    type="button"
                    onClick={() => onResetMonth(month)}
                    className="text-[10px] text-muted-foreground hover:text-foreground"
                  >
                    reset
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        <div className="text-[11px] text-muted-foreground">
          {loading ? 'Loading saved month-length overridesâ€¦' : dirty ? 'Unsaved changes.' : 'No pending changes.'}
        </div>

        {schemaError && (
          <div className="rounded-lg border border-red-200 bg-red-50 p-3">
            <p className="text-[12px] font-semibold text-red-700">hijri_month_overrides table needs setup</p>
            <p className="text-[11px] text-red-600 mt-1">
              Run the setup SQL in Supabase SQL Editor. Then click Recheck Setup.
            </p>
            <div className="mt-2 flex items-center gap-2">
              <button
                type="button"
                onClick={onCopySetupSql}
                className="text-[11px] font-semibold px-2.5 py-1.5 rounded-md bg-red-600 text-white hover:bg-red-700 transition-colors"
              >
                Copy Setup SQL
              </button>
              <button
                type="button"
                onClick={onRetrySchemaCheck}
                disabled={loading}
                className="text-[11px] font-semibold px-2.5 py-1.5 rounded-md border border-red-300 text-red-700 hover:bg-red-100 transition-colors disabled:opacity-60"
              >
                {loading ? 'Recheckingâ€¦' : 'Recheck Setup'}
              </button>
            </div>
          </div>
        )}

        <DialogFooter className="gap-2 pt-1">
          <Button variant="outline" onClick={onClose} disabled={saving}>Close</Button>
          <Button onClick={onSave} disabled={saving || loading || !dirty || !!schemaError} className="gap-2">
            {saving ? <><Loader2 size={13} className="animate-spin" /> Savingâ€¦</> : 'Save Month Lengths'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

// â”€â”€â”€ Prayer Times page â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

const BULK_TIME_FIELDS: { key: keyof PrayerTimeUpdate; label: string }[] = [
  { key: 'fajr', label: 'Fajr' },
  { key: 'fajr_jamat', label: 'Fajr Jamaat' },
  { key: 'sunrise', label: 'Sunrise' },
  { key: 'ishraq', label: 'Ishraq' },
  { key: 'duha', label: 'Duha' },
  { key: 'zawaal', label: 'Zawaal' },
  { key: 'zuhr', label: 'Zuhr' },
  { key: 'zuhr_jamat', label: 'Zuhr Jamaat' },
  { key: 'asr', label: 'Asr' },
  { key: 'asr_jamat', label: 'Asr Jamaat' },
  { key: 'maghrib', label: 'Maghrib' },
  { key: 'maghrib_jamat', label: 'Maghrib Jamaat' },
  { key: 'isha', label: 'Isha' },
  { key: 'isha_jamat', label: 'Isha Jamaat' },
  { key: 'jumu_ah_1', label: "Jumu'ah 1" },
  { key: 'jumu_ah_2', label: "Jumu'ah 2" },
];

const PrayerTimes = () => {
  const { user: currentUser } = useAuth();
  const { canEdit, canDelete } = usePermissions();
  const navigate = useNavigate();
  const initialOffset = readOffsetFromStorage() ?? 0;
  const [selectedYear,    setSelectedYear]    = useState(CURRENT_YEAR);
  const [selectedMonth,   setSelectedMonth]   = useState(CURRENT_MONTH);
  const [editingRow,      setEditingRow]      = useState<PrayerTime | null>(null);
  const [jumuahModal,     setJumuahModal]     = useState(false);
  const [csvModal,        setCsvModal]        = useState(false);
  const [bulkTimeAdjustmentOpen, setBulkTimeAdjustmentOpen] = useState(false);
  const [bulkTimeField, setBulkTimeField] = useState<keyof PrayerTimeUpdate>('maghrib_jamat');
  const [bulkTimeMinutes, setBulkTimeMinutes] = useState('5');
  const [bulkTimeDirection, setBulkTimeDirection] = useState<1 | -1>(1);
  const [bulkTimeScope, setBulkTimeScope] = useState<'month' | 'year' | 'all'>('month');
  const [previewingBulkTimeAdjustment, setPreviewingBulkTimeAdjustment] = useState(false);
  const [bulkTimePreview, setBulkTimePreview] = useState<{
    field: keyof PrayerTimeUpdate;
    delta: number;
    scope: 'month' | 'year' | 'all';
    entries: { id: string; month: number; day: number; before: string; after: string }[];
    skipped: number;
  } | null>(null);
  const [monthLengthModal, setMonthLengthModal] = useState(false);
  const [hijriOffset,     setHijriOffset]     = useState<number>(initialOffset);
  const [populatingHijri,    setPopulatingHijri]    = useState(false);
  const [populatingAllMonths,   setPopulatingAllMonths]   = useState(false);
  const [populatingMissing,     setPopulatingMissing]     = useState(false);
  const [allMonthsProgress,     setAllMonthsProgress]     = useState('');
  const [exportingCsv,          setExportingCsv]          = useState(false);
  // Hijri offset save status: 'idle' | 'saving' | 'saved' | 'error'
  const [offsetStatus,          setOffsetStatus]          = useState<'idle'|'saving'|'saved'|'error'>('idle');
  // Track the offset at which hijri_calendar was last filled â€” warn user when they change offset but haven't re-filled
  const [loadedOffset,          setLoadedOffset]          = useState<number>(initialOffset);
  const [offsetDirty,           setOffsetDirty]           = useState(false);
  const [offsetReady,           setOffsetReady]           = useState(false);
  const [offsetChangedByUser,   setOffsetChangedByUser]   = useState(false);
  const hijriOffsetRef = useRef<number>(initialOffset);
  const offsetDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const offsetStatusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [highlightDay,    setHighlightDay]    = useState<number | null>(null);
  const [searchParams,    setSearchParams]    = useSearchParams();
  const [schemaError,     setSchemaError]     = useState<string | null>(null);
  const [schemaChecked,   setSchemaChecked]   = useState(false);
  const [eidModal,        setEidModal]        = useState(false);
  const [eidPrayers,      setEidPrayers]      = useState<EidPrayer[]>([]);
  // Hijri preview: offset preview without writing to DB
  const [previewHijri,    setPreviewHijri]    = useState<Map<number, string>>(new Map());
  const [previewLoading,  setPreviewLoading]  = useState(false);
  const [previewOffset,   setPreviewOffset]   = useState<number | null>(null);
  const [todayHijriBase,  setTodayHijriBase]  = useState<string>('');
  const [todayHijriLoading, setTodayHijriLoading] = useState(false);
  const [hijriOverrideYear, setHijriOverrideYear] = useState<number>(CURRENT_YEAR + 579);
  const [hijriMonthOverrides, setHijriMonthOverrides] = useState<Map<string, 29 | 30>>(new Map());
  const [monthOverridesLoading, setMonthOverridesLoading] = useState(false);
  const [monthOverridesSaving, setMonthOverridesSaving] = useState(false);
  const [monthOverridesDirty, setMonthOverridesDirty] = useState(false);
  const [monthOverridesSchemaError, setMonthOverridesSchemaError] = useState<string | null>(null);
  const [autoFillingFuture, setAutoFillingFuture] = useState(false);
  const [pendingPrayerChanges, setPendingPrayerChanges] = useState<Record<string, PrayerTimeUpdate>>({});
  const [savingPendingPrayerChanges, setSavingPendingPrayerChanges] = useState(false);
  const [showLegend,      setShowLegend]      = useState(true);
  const [showPreviewHint, setShowPreviewHint] = useState(true);
  const previewDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoFillFutureInFlightRef = useRef(false);

  // Hijri calendar data: day â†’ entry
  const [hijriCalendar, setHijriCalendar] = useState<Map<number, HijriCalendarEntry>>(new Map());
  const [hijriLoading,  setHijriLoading]  = useState(false);

  const queryClient = useQueryClient();

  const hijriAdjustmentsDirty = offsetDirty || monthOverridesDirty;
  const applyCurrentHijriAdjustments = useCallback(
    (
      monthMap: Map<number, { hijri: string; gregorian: string }>,
      overridesSnapshot?: Map<string, 29 | 30>,
    ) => applyMonthLengthOverrides(monthMap, overridesSnapshot ?? hijriMonthOverrides),
    [hijriMonthOverrides],
  );

  const getHijriAdjustmentSnapshot = useCallback(() => ({
    offset: hijriOffsetRef.current,
    overrides: new Map(hijriMonthOverrides),
  }), [hijriMonthOverrides]);

  // Handle CSV import from URL param
  useEffect(() => {
    if (searchParams.get('import') === '1') {
      setCsvModal(true);
      setSearchParams({}, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  // Load Hijri offset from DB on mount
  useEffect(() => {
    let active = true;
    setOffsetReady(false);

    loadOffsetFromDb()
      .then((dbOffset) => {
        if (!active) return;
        const storedOffset = readOffsetFromStorage();
        const effectiveOffset = storedOffset ?? dbOffset;

        setHijriOffset(effectiveOffset);
        hijriOffsetRef.current = effectiveOffset;
        setLoadedOffset(effectiveOffset);
        writeOffsetToStorage(effectiveOffset);

        // If local value exists but DB is stale, update DB in the background.
        if (storedOffset != null && storedOffset !== dbOffset) {
          void saveOffsetToDb(storedOffset);
        }
      })
      .finally(() => {
        if (active) setOffsetReady(true);
      });

    return () => {
      active = false;
      if (offsetDebounceRef.current) {
        clearTimeout(offsetDebounceRef.current);
        offsetDebounceRef.current = null;
        // Persist immediately when leaving the page so quick navigation never loses offset.
        const latest = hijriOffsetRef.current;
        writeOffsetToStorage(latest);
        void saveOffsetToDb(latest);
      }
      if (offsetStatusTimerRef.current) {
        clearTimeout(offsetStatusTimerRef.current);
        offsetStatusTimerRef.current = null;
      }
    };
  }, []);

  const reloadMonthOverrides = useCallback(async (showToast = false) => {
    setMonthOverridesLoading(true);
    const { map, error } = await fetchAllMonthOverrides();
    setHijriMonthOverrides(map);
    const schemaMissing = !!(error && isMonthOverridesSchemaError(error));
    setMonthOverridesSchemaError(schemaMissing ? error : null);
    if (showToast) {
      if (schemaMissing) toast.error('Setup not detected yet. Run SQL, then Recheck Setup.');
      else toast.success('Month lengths setup is ready.');
    }
    setMonthOverridesLoading(false);
  }, []);

  useEffect(() => {
    void reloadMonthOverrides(false);
  }, [reloadMonthOverrides]);

  useEffect(() => {
    if (!monthLengthModal) return;
    void reloadMonthOverrides(false);
  }, [monthLengthModal, reloadMonthOverrides]);

  useEffect(() => {
    hijriOffsetRef.current = hijriOffset;
    writeOffsetToStorage(hijriOffset);
  }, [hijriOffset]);

  // Check schema once on mount
  useEffect(() => {
    ensureHijriCalendarSchema().then((result) => {
      console.log('[Schema check]', result);
      if (!result.ok) {
        setSchemaError(result.message);
      }
      setSchemaChecked(true);
    });
  }, []);

  // Load Hijri calendar whenever year/month changes (only if schema is OK)
  useEffect(() => {
    if (!schemaChecked) return;
    if (schemaError) return;
    setHijriLoading(true);
    fetchHijriCalendarMonth(selectedYear, selectedMonth).then((map) => {
      setHijriCalendar(map);
      setHijriLoading(false);
    });
  }, [selectedYear, selectedMonth, schemaChecked, schemaError]);

  // Load Eid prayers once on mount (permanent â€” no year filter)
  useEffect(() => {
    fetchEidPrayers().then(setEidPrayers);
  }, []);

  // Baseline reference: today's Hijri date with NO offset, so staff can compare quickly.
  useEffect(() => {
    let active = true;
    const now = new Date();
    setTodayHijriLoading(true);
    fetchHijriFromApi(now.getFullYear(), now.getMonth() + 1, now.getDate(), 0)
      .then(({ hijri }) => {
        if (!active) return;
        setTodayHijriBase(hijri);
        const y = parseHijriDate(hijri)?.year;
        if (y) setHijriOverrideYear(y);
      })
      .catch(() => {
        if (!active) return;
        setTodayHijriBase('Unavailable');
      })
      .finally(() => {
        if (active) setTodayHijriLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  // â”€â”€ Auto-preview on offset or month/year change (1s debounce) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  useEffect(() => {
    if (!offsetReady) return;
    const shouldAutoPreview = offsetChangedByUser || monthOverridesDirty || hijriMonthOverrides.size > 0;
    if (!shouldAutoPreview) return;
    const adjustmentSnapshot = getHijriAdjustmentSnapshot();
    if (previewDebounceRef.current) clearTimeout(previewDebounceRef.current);
    previewDebounceRef.current = setTimeout(async () => {
      setPreviewLoading(true);
      setPreviewHijri(new Map());
      try {
        const monthMap = await fetchHijriMonthFromApi(selectedYear, selectedMonth, adjustmentSnapshot.offset);
        const adjustedMap = applyCurrentHijriAdjustments(monthMap, adjustmentSnapshot.overrides);
        const preview = new Map<number, string>();
        adjustedMap.forEach(({ hijri }, day) => preview.set(day, hijri));
        setPreviewHijri(preview);
        setPreviewOffset(adjustmentSnapshot.offset);
      } catch (e) {
        console.warn('[Preview] Auto-preview failed:', e);
      } finally {
        setPreviewLoading(false);
      }
    }, 1000);
    return () => {
      if (previewDebounceRef.current) clearTimeout(previewDebounceRef.current);
    };
  }, [hijriOffset, selectedYear, selectedMonth, offsetReady, offsetChangedByUser, monthOverridesDirty, hijriMonthOverrides, getHijriAdjustmentSnapshot, applyCurrentHijriAdjustments]);

  // â”€â”€ Manual preview helper (kept for clearPreview) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  const handlePreviewHijri = async () => {
    const adjustmentSnapshot = getHijriAdjustmentSnapshot();
    setPreviewLoading(true);
    setPreviewHijri(new Map());
    try {
      const monthMap = await fetchHijriMonthFromApi(selectedYear, selectedMonth, adjustmentSnapshot.offset);
      const adjustedMap = applyCurrentHijriAdjustments(monthMap, adjustmentSnapshot.overrides);
      const preview = new Map<number, string>();
      adjustedMap.forEach(({ hijri }, day) => preview.set(day, hijri));
      setPreviewHijri(preview);
      setPreviewOffset(adjustmentSnapshot.offset);
      toast.success(`Preview ready â€” ${preview.size} days with current Hijri adjustments (offset ${adjustmentSnapshot.offset > 0 ? '+' : ''}${adjustmentSnapshot.offset}). Click "Fill Month" to save to DB.`);
    } catch (e) {
      toast.error(`Preview failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setPreviewLoading(false);
    }
  };

  const clearPreview = () => {
    setPreviewHijri(new Map());
    setPreviewOffset(null);
  };

  const setMonthOverride = (month: number, days: 29 | 30) => {
    setHijriMonthOverrides((prev) => {
      const next = new Map(prev);
      const key = `${hijriOverrideYear}-${month}`;
      if (days === 30) next.delete(key);
      else next.set(key, days);
      return next;
    });
    setMonthOverridesDirty(true);
    setOffsetDirty(true);
  };

  const resetMonthOverride = (month: number) => {
    setHijriMonthOverrides((prev) => {
      const next = new Map(prev);
      next.delete(`${hijriOverrideYear}-${month}`);
      return next;
    });
    setMonthOverridesDirty(true);
    setOffsetDirty(true);
  };

  const handleSaveMonthOverrides = async () => {
    setMonthOverridesSaving(true);
    const result = await saveMonthOverridesForYear(hijriOverrideYear, hijriMonthOverrides);
    if (!result.ok) {
      if (isMonthOverridesSchemaError(result.message)) {
        setMonthOverridesSchemaError(result.message ?? 'Missing table: hijri_month_overrides');
        toast.error('Month lengths table is missing. Copy and run setup SQL from the modal.');
      } else {
        toast.error(`Failed to save month lengths: ${result.message ?? 'Unknown error'}`);
      }
      setMonthOverridesSaving(false);
      return;
    }

    const fresh = await fetchAllMonthOverrides();
    setHijriMonthOverrides(fresh.map);
    if (fresh.error && isMonthOverridesSchemaError(fresh.error)) {
      setMonthOverridesSchemaError(fresh.error);
      toast.error('Saved, but reload of month lengths failed due to missing schema.');
      setMonthOverridesSaving(false);
      return;
    }

    setMonthOverridesSchemaError(null);
    setMonthOverridesDirty(false);
    setOffsetDirty(true);
    toast.success(`Saved Hijri month lengths for ${hijriOverrideYear}. Future dates will auto-fill in background.`);
    void runAutoFillFutureDates('month-lengths', {
      clearAdjustmentDirty: true,
      overrideSnapshot: fresh.map,
    });
    setMonthOverridesSaving(false);
  };

  const handleCopyMonthOverridesSetupSql = () => {
    navigator.clipboard.writeText(MONTH_OVERRIDES_SQL_SETUP).then(() => {
      toast.success('Copied month-overrides SQL setup to clipboard.');
    }).catch(() => {
      toast.error('Failed to copy SQL.');
    });
  };

  const runAutoFillFutureDates = useCallback(async (
    source: 'offset' | 'month-lengths' | 'manual-hijri',
    options?: {
      startAfter?: HijriCalendarEntry;
      clearAdjustmentDirty?: boolean;
      overrideSnapshot?: Map<string, 29 | 30>;
    },
  ) => {
    if (schemaError) return;
    if (autoFillFutureInFlightRef.current) return;
    if (populatingHijri || populatingAllMonths || populatingMissing) return;

    const now = new Date();
    const todayYear = now.getUTCFullYear();
    const todayMonth = now.getUTCMonth() + 1;
    const todayDay = now.getUTCDate();
    const todayStart = new Date(Date.UTC(todayYear, todayMonth - 1, todayDay));

    let rangeStart = todayStart;

    if (options?.startAfter) {
      const entry = options.startAfter;
      const fromColumns = buildDateParts(
        Number(entry.gregorian_year),
        Number(entry.gregorian_month),
        Number(entry.gregorian_day),
      );
      const fromText = parseDatePartsFromText(entry.gregorian_date, {
        defaultYear: selectedYear,
        defaultMonth: selectedMonth,
      });
      const anchor = fromColumns ?? fromText;
      if (anchor) {
        const afterAnchor = new Date(Date.UTC(anchor.year, anchor.month - 1, anchor.day));
        afterAnchor.setUTCDate(afterAnchor.getUTCDate() + 1);
        if (afterAnchor > rangeStart) rangeStart = afterAnchor;
      }
    }

    const rangeEndYear = Math.max(todayYear + AUTO_FILL_FUTURE_YEARS_AHEAD, selectedYear);
    if (rangeStart.getUTCFullYear() > rangeEndYear) return;

    const rangeLabel = `${rangeStart.getUTCFullYear()}-${rangeEndYear}`;

    autoFillFutureInFlightRef.current = true;
    setAutoFillingFuture(true);
    const sourceLabel = source === 'offset'
      ? 'offset change'
      : source === 'month-lengths'
        ? 'month-length change'
        : 'manual Hijri edit';
    const toastId = 'auto-fill-future-hijri';
    toast.loading(
      `Auto-filling future Hijri dates in background (${rangeLabel}, ${sourceLabel})...`,
      { id: toastId },
    );

    try {
      const snapshotBase = getHijriAdjustmentSnapshot();
      const snapshot = options?.overrideSnapshot
        ? {
          ...snapshotBase,
          overrides: new Map(options.overrideSnapshot),
        }
        : snapshotBase;
      const startYear = rangeStart.getUTCFullYear();
      const endYear = rangeEndYear;
      const chunkSize = 250;
      const pendingEntries: Omit<HijriCalendarEntry, 'id' | 'created_at' | 'updated_at'>[] = [];
      let missingApiDays = 0;
      let saved = 0;
      let prepared = 0;
      const errors: string[] = [];

      const flushPending = async (force = false) => {
        while (pendingEntries.length >= chunkSize || (force && pendingEntries.length > 0)) {
          const chunk = pendingEntries.splice(0, chunkSize).map((entry) => ({
            ...entry,
            updated_at: new Date().toISOString(),
          }));
          const { error } = await supabaseAdmin
            .from('hijri_calendar')
            .upsert(chunk, { onConflict: 'gregorian_year,gregorian_month,gregorian_day' });

          if (error) {
            errors.push(`DB upsert failed: ${error.message}`);
            continue;
          }
          saved += chunk.length;
        }
      };

      for (let year = startYear; year <= endYear; year++) {
        const firstMonth = year === startYear ? rangeStart.getUTCMonth() + 1 : 1;
        for (let month = firstMonth; month <= 12; month++) {
          try {
            const monthMap = await fetchHijriMonthFromApi(year, month, snapshot.offset);
            const adjustedMap = applyCurrentHijriAdjustments(monthMap, snapshot.overrides);
            const firstDay = year === startYear && month === firstMonth
              ? rangeStart.getUTCDate()
              : 1;
            const lastDay = new Date(year, month, 0).getDate();

            for (let day = firstDay; day <= lastDay; day++) {
              const result = adjustedMap.get(day);
              if (!result) {
                missingApiDays += 1;
                continue;
              }
              pendingEntries.push({
                gregorian_year: year,
                gregorian_month: month,
                gregorian_day: day,
                gregorian_date: result.gregorian,
                hijri_date: result.hijri,
              });
              prepared += 1;
            }
            await flushPending(false);
          } catch (e) {
            const reason = e instanceof Error ? e.message : String(e);
            errors.push(`API ${year}-${String(month).padStart(2, '0')} failed: ${reason}`);
          }
        }
      }

      await flushPending(true);

      if (prepared === 0 && errors.length === 0) {
        toast.message('No future Hijri dates needed an update.', { id: toastId });
        return;
      }

      if (errors.length > 0) {
        toast.warning(
          `Auto-fill saved ${saved}/${prepared} future dates. First issue: ${errors[0]}`,
          { id: toastId, duration: 7000 },
        );
      } else if (missingApiDays > 0) {
        toast.warning(
          `Auto-fill saved ${saved} future dates, but ${missingApiDays} day(s) were missing from API data.`,
          { id: toastId, duration: 6000 },
        );
      } else {
        toast.success(`Auto-filled ${saved} future Hijri dates for ${rangeLabel}.`, {
          id: toastId,
          duration: 4500,
        });
        if (options?.clearAdjustmentDirty) {
          setLoadedOffset(snapshot.offset);
          setOffsetDirty(false);
          setMonthOverridesDirty(false);
        }
      }

      const updated = await fetchHijriCalendarMonth(selectedYear, selectedMonth);
      setHijriCalendar(updated);
    } catch (e) {
      toast.error(`Background Hijri auto-fill failed: ${e instanceof Error ? e.message : String(e)}`, {
        id: toastId,
        duration: 7000,
      });
    } finally {
      setAutoFillingFuture(false);
      autoFillFutureInFlightRef.current = false;
    }
  }, [
    applyCurrentHijriAdjustments,
    getHijriAdjustmentSnapshot,
    populatingAllMonths,
    populatingHijri,
    populatingMissing,
    schemaError,
    selectedMonth,
    selectedYear,
  ]);

  const changeOffset = (delta: number) => {
    setHijriOffset((prev) => {
      const next = Math.max(-30, Math.min(30, prev + delta));
      if (next === prev) return prev;
      setOffsetChangedByUser(true);
      hijriOffsetRef.current = next;
      // Debounce DB save â€” wait 800ms after last click before saving
      if (offsetDebounceRef.current) clearTimeout(offsetDebounceRef.current);
      if (offsetStatusTimerRef.current) clearTimeout(offsetStatusTimerRef.current);
      setOffsetStatus('saving');
      setOffsetDirty(true); // flag that offset changed â€” DB data may be stale
      offsetDebounceRef.current = setTimeout(async () => {
        const { ok } = await saveOffsetToDb(next);
        setOffsetStatus(ok ? 'saved' : 'error');
        if (ok) {
          void runAutoFillFutureDates('offset', { clearAdjustmentDirty: true });
        }
        // Auto-clear after 3 seconds
        offsetStatusTimerRef.current = setTimeout(() => setOffsetStatus('idle'), 3000);
      }, 800);
      return next;
    });
  };

  const handleResetOffset = () => {
    if (offsetDebounceRef.current) clearTimeout(offsetDebounceRef.current);
    if (offsetStatusTimerRef.current) clearTimeout(offsetStatusTimerRef.current);
    hijriOffsetRef.current = 0;
    setOffsetChangedByUser(true);
    setHijriOffset(0);
    setOffsetDirty(loadedOffset !== 0); // dirty only if loaded offset wasn't 0
    setOffsetStatus('saving');
    saveOffsetToDb(0).then(({ ok }) => {
      setOffsetStatus(ok ? 'saved' : 'error');
      if (ok) {
        void runAutoFillFutureDates('offset', { clearAdjustmentDirty: true });
      }
      offsetStatusTimerRef.current = setTimeout(() => setOffsetStatus('idle'), 3000);
    });
  };

  // â”€â”€ Export Hijri CSV for selected year â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  const handleExportHijriCsv = async () => {
    setExportingCsv(true);
    try {
      const { data, error } = await supabaseAdmin
        .from('hijri_calendar')
        .select('gregorian_year, gregorian_month, gregorian_day, gregorian_date, hijri_date')
        .eq('gregorian_year', selectedYear)
        .order('gregorian_month', { ascending: true })
        .order('gregorian_day',   { ascending: true });

      if (error) throw new Error(error.message);
      if (!data || data.length === 0) {
        toast.error(`No Hijri calendar data found for ${selectedYear}. Use "Fill Month" or "Fill All ${selectedYear}" first.`);
        return;
      }

      const header = ['gregorian_day', 'gregorian_month', 'gregorian_year', 'gregorian_date', 'hijri_date'];
      const csvRows = [
        header,
        ...data.map((r) => [
          String(r.gregorian_day),
          String(r.gregorian_month),
          String(r.gregorian_year),
          r.gregorian_date ?? `${String(r.gregorian_day).padStart(2,'0')}/${String(r.gregorian_month).padStart(2,'0')}/${r.gregorian_year}`,
          r.hijri_date ?? '',
        ]),
      ];

      const csv = csvRows
        .map((row) => row.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(','))
        .join('\n');

      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url  = URL.createObjectURL(blob);
      const a    = document.createElement('a');
      a.href     = url;
      a.download = `hijri-calendar-${selectedYear}.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      toast.success(`Exported ${data.length} Hijri entries for ${selectedYear}`);
    } catch (e) {
      toast.error(`Export failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setExportingCsv(false);
    }
  };

  // â”€â”€ Fill Missing Only: Aladhan API â†’ skips days already in hijri_calendar â”€
  // Uses monthly calendar endpoint (12 calls/year) for speed
  const handleFillMissingOnly = async () => {
    if (autoFillFutureInFlightRef.current) {
      toast.message('Background Hijri auto-fill is running. Please wait a moment.');
      return;
    }
    const adjustmentSnapshot = getHijriAdjustmentSnapshot();
    const effectiveOffset = adjustmentSnapshot.offset;
    if (schemaError) { toast.error('Fix the DB schema first (see the red banner above).'); return; }
    setPopulatingMissing(true);
    const toastId = 'fill-missing-hijri';

    // Step 1: Fetch all existing entries for the year from DB
    toast.loading(`Checking existing entries for ${selectedYear}â€¦`, { id: toastId });
    const { data: existing, error: existErr } = await supabaseAdmin
      .from('hijri_calendar')
      .select('gregorian_month, gregorian_day')
      .eq('gregorian_year', selectedYear);

    if (existErr) {
      toast.error(`DB check failed: ${existErr.message}`, { id: toastId });
      setPopulatingMissing(false);
      return;
    }

    // Build a Set of keys already in DB: "month-day"
    const existingSet = new Set<string>((existing ?? []).map((r) => `${r.gregorian_month}-${r.gregorian_day}`));
    console.log(`[Fill Missing] ${existingSet.size} days already in DB for ${selectedYear}`);

    // Step 2: Build the list of missing days
    const missingDays: { month: number; day: number }[] = [];
    for (let month = 1; month <= 12; month++) {
      const lastDay = new Date(selectedYear, month, 0).getDate();
      for (let day = 1; day <= lastDay; day++) {
        if (!existingSet.has(`${month}-${day}`)) {
          missingDays.push({ month, day });
        }
      }
    }

    if (missingDays.length === 0) {
      toast.success(
        `All days for ${selectedYear} already exist in hijri_calendar - nothing to fill!`,
        { id: toastId, duration: 5000 },
      );
      setPopulatingMissing(false);
      return;
    }

    toast.loading(
      `Skipping ${existingSet.size} existing - Fetching ${missingDays.length} missing days...`,
      { id: toastId },
    );

    // Step 3: Fetch only missing days using monthly calendar API (batch by month)
    const newEntries: Omit<HijriCalendarEntry, 'id' | 'created_at' | 'updated_at'>[] = [];
    const apiFailed: string[] = [];

    // Group missing days by month for batch fetching
    const byMonth = new Map<number, number[]>();
    for (const { month, day } of missingDays) {
      if (!byMonth.has(month)) byMonth.set(month, []);
      byMonth.get(month)!.push(day);
    }

    let processedMonths = 0;
    for (const [month, days] of Array.from(byMonth.entries()).sort((a, b) => a[0] - b[0])) {
      const monthName = MONTHS_SHORT[month - 1];
      setAllMonthsProgress(`${monthName} (${processedMonths + 1}/${byMonth.size} months)`);
      toast.loading(`Fetching ${monthName} - ${days.length} missing days...`, { id: toastId });
      try {
        const monthMap = await fetchHijriMonthFromApi(selectedYear, month, effectiveOffset);
        const adjustedMap = applyCurrentHijriAdjustments(monthMap, adjustmentSnapshot.overrides);
        for (const day of days) {
          const result = adjustedMap.get(day);
          if (result) {
            newEntries.push({
              gregorian_year:  selectedYear,
              gregorian_month: month,
              gregorian_day:   day,
              gregorian_date:  result.gregorian,
              hijri_date:      result.hijri,
            });
          } else {
            apiFailed.push(`${monthName} ${day}`);
          }
        }
      } catch (e) {
        days.forEach(d => apiFailed.push(`${monthName} ${d}`));
        console.error(`[Aladhan x] ${monthName}:`, e);
      }
      processedMonths++;
      if (processedMonths < byMonth.size) await new Promise((r) => setTimeout(r, 200));
    }

    if (newEntries.length === 0) {
      toast.error(
        apiFailed.length > 0
          ? `All ${apiFailed.length} API calls failed. Check connection.`
          : 'No new entries to save.',
        { id: toastId, duration: 6000 },
      );
      setPopulatingMissing(false);
      setAllMonthsProgress('');
      return;
    }

    // Step 4: Save new entries to DB
    toast.loading(`Saving ${newEntries.length} new dates to hijri_calendar...`, { id: toastId });
    const { saved, errors } = await upsertHijriCalendarEntries(newEntries);

    if (errors.length > 0) {
      if (errors[0].includes('schema cache') || errors[0].includes('column')) {
        setSchemaError(errors[0]);
        toast.error('DB schema error - see red banner.', { id: toastId, duration: 8000 });
      } else {
        toast.error(`Saved ${saved} but ${errors.length} errors: ${errors[0]}`, { id: toastId, duration: 8000 });
      }
    } else if (apiFailed.length > 0) {
      toast.warning(
        `${saved} new days saved - ${apiFailed.length} failed (API) - ${existingSet.size} already existed`,
        { id: toastId, duration: 6000 },
      );
    } else {
      toast.success(
        `${saved} missing days filled - ${existingSet.size} days already existed (skipped)`,
        { id: toastId, duration: 5000 },
      );
    }

    const updated = await fetchHijriCalendarMonth(selectedYear, selectedMonth);
    setHijriCalendar(updated);
    setLoadedOffset(effectiveOffset);
    setOffsetDirty(false);
    setMonthOverridesDirty(false);
    setAllMonthsProgress('');
    setPopulatingMissing(false);
  };

  // â”€â”€ Fill All 12 Months: Aladhan API â†’ hijri_calendar table â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  // Uses gToHCalendar (1 call/month = 12 calls total instead of 365)
  const handlePopulateAllMonths = async () => {
    if (autoFillFutureInFlightRef.current) {
      toast.message('Background Hijri auto-fill is running. Please wait a moment.');
      return;
    }
    const adjustmentSnapshot = getHijriAdjustmentSnapshot();
    const effectiveOffset = adjustmentSnapshot.offset;
    if (schemaError) { toast.error('Fix the DB schema first (see the red banner above).'); return; }
    setPopulatingAllMonths(true);
    const toastId = 'fill-all-hijri';

    toast.loading(`Fetching all 12 months for ${selectedYear} (offset ${effectiveOffset > 0 ? '+' : ''}${effectiveOffset})â€¦`, { id: toastId });

    const allEntries: Omit<HijriCalendarEntry, 'id' | 'created_at' | 'updated_at'>[] = [];
    const apiFailed: string[] = [];

    for (let month = 1; month <= 12; month++) {
      const monthName = MONTHS_SHORT[month - 1];
      const lastDay = new Date(selectedYear, month, 0).getDate();
      setAllMonthsProgress(`${monthName} (${month}/12)`);
      toast.loading(`Fetching ${monthName} ${selectedYear}â€¦ (${month}/12)`, { id: toastId });
      try {
        const monthMap = await fetchHijriMonthFromApi(selectedYear, month, effectiveOffset);
        const adjustedMap = applyCurrentHijriAdjustments(monthMap, adjustmentSnapshot.overrides);
        for (let day = 1; day <= lastDay; day++) {
          const result = adjustedMap.get(day);
          if (result) {
            allEntries.push({
              gregorian_year:  selectedYear,
              gregorian_month: month,
              gregorian_day:   day,
              gregorian_date:  result.gregorian,
              hijri_date:      result.hijri,
            });
          } else {
            apiFailed.push(`${monthName} ${day}`);
          }
        }
      } catch (e) {
        // fall back to per-day on API error for this month
        console.error(`[Aladhan Calendar x] ${monthName}:`, e);
        apiFailed.push(`${monthName} (whole month)`);
      }
      // Small pause between months to avoid rate limiting
      if (month < 12) await new Promise((r) => setTimeout(r, 200));
    }

    if (apiFailed.length > 0) {
      toast.loading(`API: ${allEntries.length} OK, ${apiFailed.length} failed. Saving...`, { id: toastId });
    }

    toast.loading(`Saving ${allEntries.length} dates to hijri_calendar table...`, { id: toastId });
    const { saved, errors } = await upsertHijriCalendarEntries(allEntries);

    if (errors.length > 0) {
      // Schema error â€” show banner
      if (errors[0].includes('schema cache') || errors[0].includes('column')) {
        setSchemaError(errors[0]);
        toast.error('DB schema error - see the red banner for the SQL fix.', { id: toastId, duration: 8000 });
      } else {
        toast.error(`Saved ${saved} days but ${errors.length} DB error(s): ${errors[0]}`, { id: toastId, duration: 8000 });
      }
    } else if (apiFailed.length > 0) {
      toast.warning(`${saved} days saved - ${apiFailed.length} days skipped (API failure)`, { id: toastId, duration: 6000 });
    } else {
      toast.success(`All ${saved} days saved to hijri_calendar for all 12 months of ${selectedYear}`, { id: toastId, duration: 5000 });
    }

    const updated = await fetchHijriCalendarMonth(selectedYear, selectedMonth);
    setHijriCalendar(updated);
    setLoadedOffset(effectiveOffset);
    setOffsetDirty(false);
    setMonthOverridesDirty(false);
    setAllMonthsProgress('');
    setPopulatingAllMonths(false);
  };

  // â”€â”€ Fill Dates: Aladhan API â†’ hijri_calendar table (single month, batch call) â”€
  const handlePopulateHijriDates = async () => {
    if (autoFillFutureInFlightRef.current) {
      toast.message('Background Hijri auto-fill is running. Please wait a moment.');
      return;
    }
    const adjustmentSnapshot = getHijriAdjustmentSnapshot();
    const effectiveOffset = adjustmentSnapshot.offset;
    if (schemaError) { toast.error('Fix the DB schema first (see the red banner above).'); return; }
    if (!data || data.length === 0) { toast.error('No prayer times loaded for this month.'); return; }
    setPopulatingHijri(true);
    clearPreview();
    const toastId = 'fill-hijri';
    const monthName = MONTHS_FULL[selectedMonth - 1];

    toast.loading(`Fetching ${monthName} from Aladhan APIâ€¦`, { id: toastId });

    let monthMap: Map<number, { hijri: string; gregorian: string }>;
    try {
      monthMap = await fetchHijriMonthFromApi(selectedYear, selectedMonth, effectiveOffset);
      monthMap = applyCurrentHijriAdjustments(monthMap, adjustmentSnapshot.overrides);
    } catch (e) {
      toast.error(`Aladhan API failed: ${e instanceof Error ? e.message : String(e)}`, { id: toastId, duration: 7000 });
      setPopulatingHijri(false);
      return;
    }

    const resolved: Omit<HijriCalendarEntry, 'id' | 'created_at' | 'updated_at'>[] = [];
    const apiFailed: number[] = [];

    for (const row of data) {
      const result = monthMap.get(row.day);
      if (result) {
        resolved.push({
          gregorian_year:  selectedYear,
          gregorian_month: selectedMonth,
          gregorian_day:   row.day,
          gregorian_date:  result.gregorian,
          hijri_date:      result.hijri,
        });
      } else {
        apiFailed.push(row.day);
      }
    }

    if (apiFailed.length > 0) {
      toast.warning(`Missing ${apiFailed.length} days from API: ${apiFailed.join(', ')}`, { id: toastId, duration: 5000 });
    }

    toast.loading(`Saving ${resolved.length} dates to hijri_calendarâ€¦`, { id: toastId });
    const { saved, errors } = await upsertHijriCalendarEntries(resolved);

    if (errors.length > 0) {
      if (errors[0].includes('schema cache') || errors[0].includes('column')) {
        setSchemaError(errors[0]);
        toast.error('DB schema error â€” see the red banner for the SQL fix.', { id: toastId, duration: 8000 });
      } else {
        toast.error(`${errors.length} DB write(s) failed: ${errors[0]}`, { id: toastId, duration: 8000 });
      }
    } else {
      toast.success(`âœ“ ${saved} days saved to hijri_calendar for ${monthName}`, { id: toastId, duration: 4000 });
      const updated = await fetchHijriCalendarMonth(selectedYear, selectedMonth);
      setHijriCalendar(updated);
      setLoadedOffset(effectiveOffset);
      setOffsetDirty(false);
      setMonthOverridesDirty(false);
    }
    setPopulatingHijri(false);
  };

  const { data, isLoading, isError, refetch, isFetching } = useQuery({
    queryKey: ['prayer_times', selectedMonth],
    queryFn: () => fetchPrayerTimes(selectedMonth),
    staleTime: 30_000,
  });

  const isViewingCurrentYear = selectedYear === CURRENT_YEAR;
  const {
    data: livePrayerYear,
    error: livePrayerYearError,
    isError: isLivePrayerYearError,
    isLoading: isLivePrayerYearLoading,
    isFetching: isLivePrayerYearFetching,
    refetch: refetchLivePrayerYear,
    dataUpdatedAt: livePrayerYearUpdatedAt,
  } = useQuery({
    queryKey: ['masjidbox-prayer-times-year', selectedYear],
    queryFn: () => fetchMasjidboxPrayerTimesYear(selectedYear),
    staleTime: 0,
    refetchInterval: isViewingCurrentYear ? 3_000 : false,
  });

  const editablePrayerKeys = useMemo<(keyof PrayerTimeUpdate)[]>(() => [
    'fajr', 'fajr_jamat', 'sunrise', 'ishraq', 'duha', 'zawaal',
    'zuhr', 'zuhr_jamat', 'asr', 'asr_jamat',
    'maghrib', 'maghrib_jamat', 'isha', 'isha_jamat',
    'jumu_ah_1', 'jumu_ah_2',
  ], []);

  const logPrayerActivity = useCallback((params: {
    action: string;
    entityLabel: string;
    details?: Record<string, unknown>;
    entityId?: string;
  }) => {
    if (!currentUser?.username) return;
    void logActivity({
      username: currentUser.username,
      user_role: currentUser.role,
      action: params.action,
      entity_type: 'prayer',
      entity_id: params.entityId ?? null,
      entity_label: params.entityLabel,
      details: params.details ?? null,
    });
  }, [currentUser]);

  const masjidboxSyncInProgress = useRef(false);
  useEffect(() => {
    if (!isViewingCurrentYear || !livePrayerYear || !canEdit || masjidboxSyncInProgress.current) return;

    masjidboxSyncInProgress.current = true;
    void syncMasjidboxPrayerTimesYear(selectedYear, livePrayerYear)
      .then((updatedRows) => {
        const updatedByMonth = new Map<number, Map<string, PrayerTime>>();
        updatedRows.forEach((row) => {
          const monthRows = updatedByMonth.get(row.month) ?? new Map<string, PrayerTime>();
          monthRows.set(row.id, row);
          updatedByMonth.set(row.month, monthRows);
        });
        updatedByMonth.forEach((rowsById, month) => {
          queryClient.setQueryData<PrayerTime[]>(['prayer_times', month], (old) => (
            old?.map((row) => rowsById.get(row.id) ?? row)
          ));
        });
        if (updatedRows.length > 0) {
          void queryClient.invalidateQueries({ queryKey: ['prayer_times'] });
        }
      })
      .catch((error: unknown) => {
        toast.error(
          `Masjidbox times could not be saved to the portal: ${error instanceof Error ? error.message : String(error)}`,
          { id: 'masjidbox-prayer-times-sync' },
        );
      })
      .finally(() => {
        masjidboxSyncInProgress.current = false;
      });
  }, [canEdit, isViewingCurrentYear, livePrayerYear, livePrayerYearUpdatedAt, queryClient, selectedYear]);

  const visibleData = useMemo(() => {
    if (!data) return data;
    return data.map((row) => {
      const pending = pendingPrayerChanges[row.id];
      return pending ? ({ ...row, ...pending } as PrayerTime) : row;
    });
  }, [data, pendingPrayerChanges]);

  const handleSaved = useCallback((updated: PrayerTime) => {
    let previousRow: PrayerTime | undefined;
    queryClient.setQueryData<PrayerTime[]>(['prayer_times', selectedMonth], (old) => {
      if (!old) return old;
      previousRow = old.find((row) => row.id === updated.id);
      return old.map((row) => (row.id === updated.id ? updated : row));
    });

    const changedFields = editablePrayerKeys.filter((key) => {
      const before = (previousRow?.[key as keyof PrayerTime] as string | null | undefined) ?? null;
      const after = (updated[key as keyof PrayerTime] as string | null | undefined) ?? null;
      return before !== after;
    });

    if (changedFields.length > 0) {
      const monthName = MONTHS_FULL[(updated.month ?? selectedMonth) - 1] ?? `Month ${updated.month ?? selectedMonth}`;
      logPrayerActivity({
        action: 'update',
        entityId: updated.id,
        entityLabel: `Prayer times changed - ${monthName} ${updated.day}`,
        details: {
          month: updated.month ?? selectedMonth,
          day: updated.day,
          fields: changedFields,
        },
      });
    }

    setPendingPrayerChanges((prev) => {
      const next = { ...prev };
      delete next[updated.id];
      return next;
    });

    setHighlightDay(updated.day);
    setTimeout(() => setHighlightDay(null), 2500);
    setEditingRow(null);
  }, [editablePrayerKeys, logPrayerActivity, queryClient, selectedMonth]);

  const pendingPrayerRowsCount = Object.keys(pendingPrayerChanges).length;
  const pendingPrayerCellCount = Object.values(pendingPrayerChanges)
    .reduce((sum, item) => sum + Object.keys(item).length, 0);

  const handleDiscardPendingPrayerChanges = () => {
    setPendingPrayerChanges({});
    toast.success('Discarded pending prayer time edits.');
  };

  const handleSavePendingPrayerChanges = async () => {
    const entries = Object.entries(pendingPrayerChanges);
    if (entries.length === 0) return;

    setSavingPendingPrayerChanges(true);
    const updatedRows: PrayerTime[] = [];
    const failedIds: string[] = [];

    const batchSize = 8;
    for (let index = 0; index < entries.length; index += batchSize) {
      const batch = entries.slice(index, index + batchSize);
      await Promise.all(batch.map(async ([id, payload]) => {
        try {
          const result = await updatePrayerTime(id, payload);
          if (result[0]) updatedRows.push(result[0]);
          else failedIds.push(id);
        } catch {
          failedIds.push(id);
        }
      }));
    }

    if (updatedRows.length > 0) {
      const updatedByMonth = new Map<number, Map<string, PrayerTime>>();
      updatedRows.forEach((row) => {
        const monthRows = updatedByMonth.get(row.month) ?? new Map<string, PrayerTime>();
        monthRows.set(row.id, row);
        updatedByMonth.set(row.month, monthRows);
      });
      updatedByMonth.forEach((rowsById, month) => {
        queryClient.setQueryData<PrayerTime[]>(['prayer_times', month], (old) => {
          if (!old) return old;
          return old.map((row) => rowsById.get(row.id) ?? row);
        });
      });
      void queryClient.invalidateQueries({ queryKey: ['prayer_times'] });
    }

    setPendingPrayerChanges((prev) => {
      if (failedIds.length === 0) return {};
      const keep: Record<string, PrayerTimeUpdate> = {};
      failedIds.forEach((id) => {
        if (prev[id]) keep[id] = prev[id];
      });
      return keep;
    });

    if (failedIds.length === 0) {
      toast.success(`Saved ${updatedRows.length} day change(s).`);
    } else {
      toast.error(`Saved ${updatedRows.length}, but ${failedIds.length} failed. Please retry.`);
    }

    if (updatedRows.length > 0) {
      const uniqueDates = new Set(updatedRows.map((row) => `${row.month}-${row.day}`));
      logPrayerActivity({
        action: 'update',
        entityLabel: 'Prayer times changed (bulk)',
        details: {
          months: Array.from(new Set(updatedRows.map((row) => row.month))).sort((a, b) => a - b),
          display_year: selectedYear,
          updated_days: uniqueDates.size,
          updated_rows: updatedRows.length,
          failed_rows: failedIds.length,
        },
      });
    }

    setSavingPendingPrayerChanges(false);
  };

  const previewBulkTimeAdjustment = async () => {
    const minutes = Number(bulkTimeMinutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
      toast.error('Enter a whole number of minutes between 1 and 1440.');
      return;
    }

    setPreviewingBulkTimeAdjustment(true);
    try {
      const rows = bulkTimeScope === 'month' ? (data ?? []) : await fetchPrayerTimes();
      const delta = minutes * bulkTimeDirection;
      const entries: NonNullable<typeof bulkTimePreview>['entries'] = [];
      let skipped = 0;

      rows.forEach((row) => {
        const pending = pendingPrayerChanges[row.id];
        const currentValue = pending && Object.prototype.hasOwnProperty.call(pending, bulkTimeField)
          ? pending[bulkTimeField]
          : row[bulkTimeField];
        const match = typeof currentValue === 'string'
          ? currentValue.trim().match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/)
          : null;
        if (!match) {
          skipped++;
          return;
        }

        const hour = Number(match[1]);
        const minute = Number(match[2]);
        if (hour > 23 || minute > 59) {
          skipped++;
          return;
        }

        const total = ((hour * 60 + minute + delta) % 1440 + 1440) % 1440;
        entries.push({
          id: row.id,
          month: row.month,
          day: row.day,
          before: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
          after: `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`,
        });
      });

      if (entries.length === 0) {
        toast.error('No valid times found for this column in the selected scope.');
        setBulkTimePreview(null);
        return;
      }

      setBulkTimePreview({
        field: bulkTimeField,
        delta,
        scope: bulkTimeScope,
        entries,
        skipped,
      });
    } catch (error) {
      toast.error(`Could not load prayer times for preview: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setPreviewingBulkTimeAdjustment(false);
    }
  };

  const stageBulkTimeAdjustment = () => {
    if (!bulkTimePreview) return;
    setPendingPrayerChanges((previous) => {
      const next = { ...previous };
      bulkTimePreview.entries.forEach((entry) => {
        next[entry.id] = {
          ...next[entry.id],
          [bulkTimePreview.field]: entry.after,
        };
      });
      return next;
    });
    const adjustmentLabel = `${bulkTimePreview.delta > 0 ? '+' : ''}${bulkTimePreview.delta} min`;
    toast.success(`Staged ${adjustmentLabel} for ${bulkTimePreview.entries.length} day(s). Save Changes to apply.`);
    setBulkTimeAdjustmentOpen(false);
    setBulkTimePreview(null);
  };

  const handleJumuahApplied = useCallback((summary: { year: number; months: number[]; totalFridays: number }) => {
    const monthLabels = summary.months.map((month) => MONTHS_SHORT[month - 1]);
    logPrayerActivity({
      action: 'update',
      entityLabel: `Jumu'ah times changed (${summary.year})`,
      details: {
        year: summary.year,
        months: monthLabels,
        total_fridays: summary.totalFridays,
      },
    });
  }, [logPrayerActivity]);

  const handleHijriSaved = useCallback((day: number, entry: HijriCalendarEntry) => {
    setHijriCalendar((prev) => new Map(prev).set(day, entry));
    void runAutoFillFutureDates('manual-hijri', { startAfter: entry, clearAdjustmentDirty: false });
  }, [runAutoFillFutureDates]);

  const handleCsvImported = useCallback((updatedByMonth: Map<number, PrayerTime[]>) => {
    updatedByMonth.forEach((rows, m) => {
      if (rows.length > 0) {
        const sorted = [...rows].sort((a, b) => a.day - b.day);
        queryClient.setQueryData<PrayerTime[]>(['prayer_times', m], sorted);
      }
    });
    setCsvModal(false);
    updatedByMonth.forEach((_rows, m) => {
      queryClient.invalidateQueries({ queryKey: ['prayer_times', m] });
    });
  }, [queryClient]);

  const refreshPrayerPageData = useCallback(async () => {
    await Promise.all([
      refetch(),
      refetchLivePrayerYear(),
    ]);
  }, [refetch, refetchLivePrayerYear]);

  const isRefreshingAnyData = isFetching || isLivePrayerYearFetching;

  const monthHasBSTChange = (m: number) => m === 3 || m === 10;
  const isBstMonth = isBST(selectedYear, selectedMonth, 15);
  const offsetLabel = `${hijriOffset >= 0 ? '+' : ''}${hijriOffset}`;
  const yearOptions = useMemo(() => {
    const start = CURRENT_YEAR - 10;
    const end = CURRENT_YEAR + 10;
    const years: number[] = [];
    for (let y = start; y <= end; y++) years.push(y);
    if (selectedYear < start) years.unshift(selectedYear);
    if (selectedYear > end) years.push(selectedYear);
    return years;
  }, [selectedYear]);
  const tableRows = visibleData ?? [];
  const hijriCoverageCount = tableRows.filter((row) => !!hijriCalendar.get(row.day)?.hijri_date).length;
  const previewDiffCount = data
    ? data.filter((row) => {
        const db = hijriCalendar.get(row.day)?.hijri_date;
        const pre = previewHijri.get(row.day);
        return !!pre && (!db || db !== pre);
      }).length
    : 0;
  const hasPendingPreview = previewHijri.size > 0 && previewDiffCount > 0;
  const hasBottomActions = hasPendingPreview || pendingPrayerRowsCount > 0;

  return (
    <div className="flex min-h-screen bg-background">
      <Sidebar />
      <main className="flex-1 flex flex-col min-w-0 pt-14 md:pt-0 overflow-x-hidden">

        {/* â”€â”€ Page Banner â”€â”€ */}
        <div className="bg-white border-b border-[hsl(140_20%_88%)] px-4 sm:px-8 pt-4 pb-0">
          <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3 mb-3">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-[hsl(142_50%_93%)] flex items-center justify-center shrink-0">
                <CalendarDays size={20} className="text-[hsl(142_60%_32%)]" />
              </div>
              <div>
                <h1 className="text-2xl font-semibold tracking-tight text-foreground">Prayer Times</h1>
                <p className="text-xs text-muted-foreground mt-0.5">
                  {MONTHS_FULL[selectedMonth - 1]} {selectedYear} · {data?.length ?? 0} days ·{' '}
                  {isBstMonth
                    ? <span className="font-semibold text-[hsl(142_60%_32%)]">BST (UTC+1)</span>
                    : <span className="font-medium text-slate-500">GMT (UTC+0)</span>}
                  {monthHasBSTChange(selectedMonth) && <span className="ml-2 text-amber-600 font-medium">Clock change</span>}
                  {hijriLoading && <span className="ml-2 text-[#7c3aed]">· loading Hijri...</span>}
                  {!hijriLoading && hijriCalendar.size > 0 && (
                    <span className="ml-2 text-[#7c3aed]">· {hijriCalendar.size} Hijri dates</span>
                  )}
                  {isViewingCurrentYear && livePrayerYear && canEdit && (
                    <span className="ml-2 font-medium text-[hsl(142_60%_32%)]">
                      · Masjidbox syncs to portal every 3 sec
                    </span>
                  )}
                  {livePrayerYear && !canEdit && isViewingCurrentYear && (
                    <span className="ml-2 text-amber-700">· Edit permission required to sync Masjidbox times to the portal</span>
                  )}
                  {isLivePrayerYearLoading && (
                    <span className="ml-2 text-muted-foreground">· Loading Masjidbox times…</span>
                  )}
                  {isLivePrayerYearError && (
                    <span className="ml-2 text-red-600">
                      · Masjidbox unavailable; showing saved times ({livePrayerYearError instanceof Error ? livePrayerYearError.message : 'unknown error'})
                    </span>
                  )}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 sm:justify-end w-full sm:w-auto overflow-x-auto pb-1">
              <div className="flex items-center gap-1.5 rounded-xl border border-[hsl(270_45%_82%)] bg-[hsl(270_40%_97%)] px-2 py-1">
                <span className="text-[10px] font-bold uppercase tracking-wide text-[#7c3aed]">Hijri Tools</span>

                <div className="flex flex-col gap-0.5 rounded-lg px-2 py-1 bg-white border border-[hsl(270_35%_85%)]">
                  <div className="flex items-center gap-1">
                    <span className="text-[10px] font-bold uppercase tracking-wide text-muted-foreground mr-1">Offset</span>
                    <button onClick={() => changeOffset(-1)} className="w-5 h-5 flex items-center justify-center rounded hover:bg-[hsl(270_40%_96%)] transition-colors"><Minus size={10} /></button>
                    <span className={`text-xs font-bold tabular-nums w-8 text-center ${hijriOffset === 0 ? 'text-muted-foreground' : hijriOffset > 0 ? 'text-emerald-600' : 'text-orange-500'}`}>
                      {hijriOffset > 0 ? `+${hijriOffset}` : hijriOffset === 0 ? '+/-0' : hijriOffset}
                    </span>
                    <button onClick={() => changeOffset(1)} className="w-5 h-5 flex items-center justify-center rounded hover:bg-[hsl(270_40%_96%)] transition-colors"><Plus size={10} /></button>
                    {hijriOffset !== 0 && (
                      <button onClick={handleResetOffset} className="ml-1 text-[9px] text-muted-foreground hover:text-foreground">
                        reset
                      </button>
                    )}
                    {offsetStatus === 'saving' && (
                      <span className="ml-1 flex items-center gap-0.5">
                        <Loader2 size={9} className="animate-spin text-muted-foreground" />
                      </span>
                    )}
                    {offsetStatus === 'saved' && (
                      <span className="ml-1 flex items-center gap-0.5" title="Saved to database">
                        <CheckCircle2 size={10} className="text-emerald-500" />
                      </span>
                    )}
                    {offsetStatus === 'error' && (
                      <span className="ml-1 flex items-center gap-0.5" title="DB save failed">
                        <XCircle size={10} className="text-red-500" />
                      </span>
                    )}
                  </div>
                  <div className="text-[9px] font-medium text-[#7c3aed]/75 leading-tight pl-[2px]">
                    Today (no offset): {todayHijriLoading ? 'Loading...' : (todayHijriBase || 'Unavailable')}
                  </div>
                </div>

                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setMonthLengthModal(true)}
                  disabled={monthOverridesLoading || monthOverridesSaving}
                  className="gap-2 hidden sm:inline-flex"
                  title="Set Hijri month lengths (29/30)"
                >
                  {(monthOverridesLoading || monthOverridesSaving)
                    ? <Loader2 size={14} className="animate-spin" />
                    : <SlidersHorizontal size={14} />}
                  Month Lengths
                </Button>
              </div>

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" size="sm" className="gap-2 sm:hidden">
                    <MoreHorizontal size={14} /> Actions
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-56">
                  <DropdownMenuLabel>Mobile Actions</DropdownMenuLabel>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onClick={handlePopulateHijriDates}
                    disabled={populatingHijri || populatingAllMonths || !data || data.length === 0 || !!schemaError}
                  >
                    <Moon size={14} className="mr-2" /> Fill Hijri ({MONTHS_SHORT[selectedMonth - 1]})
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={handlePopulateAllMonths}
                    disabled={populatingAllMonths || populatingHijri || populatingMissing || !!schemaError}
                  >
                    <Moon size={14} className="mr-2" /> Fill Full Year {selectedYear}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={handleFillMissingOnly}
                    disabled={populatingMissing || populatingAllMonths || populatingHijri || !!schemaError}
                  >
                    <Zap size={14} className="mr-2" /> {populatingMissing ? 'Filling Missing...' : 'Fill Missing Days'}
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled>
                    <Database size={14} className="mr-2" /> Hijri: {hijriCoverageCount}/{tableRows.length || 0}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={clearPreview} disabled={previewHijri.size === 0 || previewLoading}>
                    <Database size={14} className="mr-2" /> Clear Hijri Preview
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={handleExportHijriCsv}
                    disabled={exportingCsv || populatingAllMonths || populatingHijri}
                  >
                    {exportingCsv ? <Loader2 size={14} className="mr-2 animate-spin" /> : <Download size={14} className="mr-2" />} Export Hijri CSV
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => setCsvModal(true)}>
                    <Upload size={14} className="mr-2" /> Import
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => {
                    setBulkTimePreview(null);
                    setBulkTimeAdjustmentOpen(true);
                  }} disabled={!canEdit}>
                    <SlidersHorizontal size={14} className="mr-2" /> Bulk Adjust Times
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => setMonthLengthModal(true)} disabled={monthOverridesLoading || monthOverridesSaving}>
                    <SlidersHorizontal size={14} className="mr-2" /> Month Lengths
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => setJumuahModal(true)}>
                    <CalendarCheck size={14} className="mr-2" /> Set Jumu'ah
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => setEidModal(true)}>
                    <Star size={14} className="mr-2" /> Eid Times
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => refreshPrayerPageData()} disabled={isRefreshingAnyData}>
                    <RefreshCw size={14} className={`mr-2 ${isRefreshingAnyData ? 'animate-spin' : ''}`} /> Refresh Data
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuCheckboxItem
                    checked={showLegend}
                    onCheckedChange={(checked) => setShowLegend(checked === true)}
                  >
                    Show Legend
                  </DropdownMenuCheckboxItem>
                  <DropdownMenuCheckboxItem
                    checked={showPreviewHint}
                    onCheckedChange={(checked) => setShowPreviewHint(checked === true)}
                  >
                    Show Preview Banner
                  </DropdownMenuCheckboxItem>
                </DropdownMenuContent>
              </DropdownMenu>

              <Button variant="outline" size="sm" onClick={() => setCsvModal(true)} className="gap-2 hidden sm:inline-flex">
                <Upload size={14} /> Import
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setBulkTimePreview(null);
                  setBulkTimeAdjustmentOpen(true);
                }}
                disabled={!canEdit}
                className="gap-2 hidden sm:inline-flex"
              >
                <SlidersHorizontal size={14} /> Bulk Adjust
              </Button>

              <div className="hidden sm:block">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" size="sm" className="gap-2">
                    <MoreHorizontal size={14} /> Advanced
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-56">
                  <DropdownMenuLabel>Advanced Actions</DropdownMenuLabel>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onClick={handlePopulateHijriDates}
                    disabled={populatingHijri || populatingAllMonths || !data || data.length === 0 || !!schemaError}
                  >
                    <Moon size={14} className="mr-2" /> Fill Hijri ({MONTHS_SHORT[selectedMonth - 1]})
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={handlePopulateAllMonths}
                    disabled={populatingAllMonths || populatingHijri || populatingMissing || !!schemaError}
                  >
                    <Moon size={14} className="mr-2" /> Fill Full Year {selectedYear}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={handleFillMissingOnly}
                    disabled={populatingMissing || populatingAllMonths || populatingHijri || !!schemaError}
                  >
                    <Zap size={14} className="mr-2" /> {populatingMissing ? 'Filling Missing...' : 'Fill Missing Days'}
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled>
                    <Database size={14} className="mr-2" /> Hijri: {hijriCoverageCount}/{tableRows.length || 0}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={clearPreview} disabled={previewHijri.size === 0 || previewLoading}>
                    <Database size={14} className="mr-2" /> Clear Hijri Preview
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={handleExportHijriCsv}
                    disabled={exportingCsv || populatingAllMonths || populatingHijri}
                  >
                    {exportingCsv ? <Loader2 size={14} className="mr-2 animate-spin" /> : <Download size={14} className="mr-2" />} Export Hijri CSV
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => setJumuahModal(true)}>
                    <CalendarCheck size={14} className="mr-2" /> Set Jumu'ah
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => setEidModal(true)}>
                    <Star size={14} className="mr-2" /> Eid Times
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => refreshPrayerPageData()} disabled={isRefreshingAnyData}>
                    <RefreshCw size={14} className={`mr-2 ${isRefreshingAnyData ? 'animate-spin' : ''}`} /> Refresh Data
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              </div>

              <div className="hidden sm:block">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" size="sm" className="gap-2">
                    <SlidersHorizontal size={14} /> View Options
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-56">
                  <DropdownMenuLabel>Display</DropdownMenuLabel>
                  <DropdownMenuSeparator />
                  <DropdownMenuCheckboxItem
                    checked={showLegend}
                    onCheckedChange={(checked) => setShowLegend(checked === true)}
                  >
                    Show Legend
                  </DropdownMenuCheckboxItem>
                  <DropdownMenuCheckboxItem
                    checked={showPreviewHint}
                    onCheckedChange={(checked) => setShowPreviewHint(checked === true)}
                  >
                    Show Preview Banner
                  </DropdownMenuCheckboxItem>
                </DropdownMenuContent>
              </DropdownMenu>
              </div>

              {/* Hijri-adjustment warning */}
              {hijriAdjustmentsDirty && hijriCalendar.size > 0 && (
                <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-amber-300 bg-amber-50 text-amber-800 animate-pulse">
                  <span className="text-[11px]">!</span>
                  <span className="text-[10px] font-semibold">
                    {autoFillingFuture
                      ? 'Hijri adjustments changed - auto-filling all future years in background...'
                      : 'Hijri adjustments changed - all future years now auto-fill in background.'}
                  </span>
                </div>
              )}

            </div>
          </div>

          {/* Month selector */}
          <div className="pb-4">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-[10px] font-bold text-muted-foreground uppercase tracking-widest">Month</span>
              <div className="relative">
                <select
                  value={selectedMonth}
                  onChange={(e) => setSelectedMonth(Number(e.target.value))}
                  className="h-8 appearance-none rounded-lg border border-[hsl(140_20%_88%)] bg-white pl-3 pr-8 text-xs font-semibold text-foreground shadow-sm focus:outline-none focus:border-[hsl(142_60%_45%)]"
                >
                  {MONTHS_FULL.map((name, i) => {
                    const month = i + 1;
                    const hasClock = monthHasBSTChange(month);
                    return (
                      <option key={month} value={month}>
                        {name}{hasClock ? ' *' : ''}
                      </option>
                    );
                  })}
                </select>
                <ChevronDown size={14} className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground" />
              </div>

              <span className="text-[10px] font-bold text-muted-foreground uppercase tracking-widest ml-1">Year</span>
              <div className="relative">
                <select
                  value={selectedYear}
                  onChange={(e) => setSelectedYear(Number(e.target.value))}
                  className="h-8 appearance-none rounded-lg border border-[hsl(140_20%_88%)] bg-white pl-3 pr-8 text-xs font-semibold text-foreground shadow-sm focus:outline-none focus:border-[hsl(142_60%_45%)]"
                >
                  {yearOptions.map((year) => (
                    <option key={year} value={year}>
                      {year}
                    </option>
                  ))}
                </select>
                <ChevronDown size={14} className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground" />
              </div>
              {selectedYear === CURRENT_YEAR && (
                <span className="text-[10px] font-bold text-[hsl(142_60%_35%)] bg-[hsl(142_50%_93%)] px-1.5 py-0.5 rounded-full">Current</span>
              )}
              {selectedYear !== CURRENT_YEAR && (
                <button
                  onClick={() => setSelectedYear(CURRENT_YEAR)}
                  className="text-[10px] font-medium px-2 py-1 rounded-lg border border-[hsl(142_50%_75%)] text-[hsl(142_60%_32%)] hover:bg-[hsl(142_50%_95%)] transition-colors"
                >Today's year</button>
              )}

              {hasPendingPreview && (
                <span className="inline-flex items-center gap-1.5 text-[10px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 px-2 py-1 rounded-full">
                  <span className="w-1.5 h-1.5 rounded-full bg-amber-500" /> Unsaved Hijri preview changes
                </span>
              )}

              <span className="text-[10px] text-muted-foreground">* BST/GMT change month</span>
            </div>
          </div>
        </div>

        {/* Legend */}
        {showLegend && (
          <div className="px-3 sm:px-8 py-1.5 bg-[hsl(140_30%_97%)] border-b border-[hsl(140_20%_88%)] text-xs text-muted-foreground">
          <div className="flex items-center gap-2 overflow-x-auto whitespace-nowrap">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-white/80 border border-[hsl(140_20%_88%)] px-2 py-0.5"><span className="inline-block w-3 h-3 rounded bg-[#fef9ec] border border-amber-200" />Friday</span>
          <span className="inline-flex items-center gap-1.5 rounded-full bg-white/80 border border-[hsl(140_20%_88%)] px-2 py-0.5"><span className="inline-block w-3 h-3 rounded bg-[#eff6ff] border border-blue-200" />Today</span>
          <span className="inline-flex items-center gap-1.5 rounded-full bg-white/80 border border-[hsl(140_20%_88%)] px-2 py-0.5"><span className="inline-block px-1 py-0.5 rounded bg-emerald-100 text-emerald-700 font-bold text-[9px]">BST</span>Summer</span>
          <span className="inline-flex items-center gap-1.5 rounded-full bg-white/80 border border-[hsl(140_20%_88%)] px-2 py-0.5"><span className="inline-block px-1 py-0.5 rounded bg-slate-100 text-slate-600 font-bold text-[9px]">GMT</span>Winter</span>
          {hijriCalendar.size > 0 && (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-white/80 border border-[hsl(140_20%_88%)] px-2 py-0.5"><span className="inline-block w-3 h-3 rounded bg-[hsl(270_50%_95%)] border border-[hsl(270_50%_75%)]" /><span className="text-[#7c3aed]">Hijri DB</span></span>
          )}
          </div>
          </div>
        )}

        {/* Content */}
        <div className={`px-2 sm:px-6 py-4 flex-1 overflow-x-auto ${hasBottomActions ? 'pb-40 sm:pb-6' : ''}`}>

          {/* DB Schema Error Banner */}
          {schemaError && (
            <DbSetupBanner onDismiss={() => {
              setSchemaError(null);
              schemaMigrated = false;
              ensureHijriCalendarSchema().then((r) => {
                if (!r.ok) setSchemaError(r.message);
                else {
                  fetchHijriCalendarMonth(selectedYear, selectedMonth).then(setHijriCalendar);
                }
              });
            }} />
          )}

          {isLoading && (
            <div className="flex items-center justify-center h-64 gap-3 text-muted-foreground">
              <Loader2 size={20} className="animate-spin text-[hsl(142_60%_35%)]" />
              <span className="text-sm">Loading prayer times...</span>
            </div>
          )}
          {isError && (
            <div className="flex items-center gap-3 p-4 rounded-xl border border-destructive/30 bg-destructive/5 text-sm text-destructive">
              <AlertCircle size={16} /> Failed to load data. Check connection and try refreshing.
            </div>
          )}
          {!isLoading && !isError && data && (
            <>
              <PrayerTimesTable
                data={visibleData}
                year={selectedYear}
                hijriOffset={hijriOffset}
                hijriCalendar={hijriCalendar}
                previewHijri={previewHijri}
                pendingChanges={pendingPrayerChanges}
                eidPrayers={eidPrayers}
                onEdit={setEditingRow}
                highlightDay={highlightDay}
                showHijriCoverageBar={false}
              />

            </>
          )}
        </div>

        {hasBottomActions && (
          <div className="fixed bottom-0 inset-x-0 z-50 md:sticky md:bottom-0">
            {hasPendingPreview && (
              <div className="border-t border-amber-300 bg-amber-50/95 backdrop-blur px-4 sm:px-8 py-3">
                <div className="flex items-center justify-between gap-3 flex-wrap">
                  <p className="text-xs font-semibold text-amber-800">
                    You have preview-only Hijri changes for {previewDiffCount} day(s). Apply to save these dates to the database.
                  </p>
                  <div className="flex items-center gap-2">
                    <Button variant="outline" size="sm" onClick={clearPreview}>Discard Preview</Button>
                    <Button
                      size="sm"
                      onClick={handlePopulateHijriDates}
                      disabled={populatingHijri || !!schemaError}
                      className="gap-2"
                    >
                      {populatingHijri ? <Loader2 size={14} className="animate-spin" /> : <Moon size={14} />}
                      {populatingHijri ? 'Applying Hijri...' : `Apply Hijri (${offsetLabel})`}
                    </Button>
                  </div>
                </div>
              </div>
            )}

            {pendingPrayerRowsCount > 0 && (
              <div className="border-t border-amber-300 bg-amber-50/95 backdrop-blur px-4 sm:px-8 py-3">
                <div className="flex items-center justify-between gap-3 flex-wrap">
                  <p className="text-xs font-semibold text-amber-800">
                    {pendingPrayerCellCount} changes pending across {pendingPrayerRowsCount} day(s).
                  </p>
                  <div className="flex items-center gap-2">
                    <Button variant="outline" size="sm" onClick={handleDiscardPendingPrayerChanges} disabled={savingPendingPrayerChanges}>
                      Discard
                    </Button>
                    <Button size="sm" onClick={handleSavePendingPrayerChanges} disabled={savingPendingPrayerChanges} className="gap-2">
                      {savingPendingPrayerChanges ? <Loader2 size={14} className="animate-spin" /> : null}
                      {savingPendingPrayerChanges ? 'Saving Changes...' : 'Save Changes'}
                    </Button>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </main>

      <JumuahYearModal
        open={jumuahModal}
        onClose={() => setJumuahModal(false)}
        year={selectedYear}
        queryClient={queryClient}
        onApplied={handleJumuahApplied}
      />
      <HijriMonthLengthModal
        open={monthLengthModal}
        onClose={() => setMonthLengthModal(false)}
        hijriYear={hijriOverrideYear}
        setHijriYear={setHijriOverrideYear}
        overrides={hijriMonthOverrides}
        onSetMonthDays={setMonthOverride}
        onResetMonth={resetMonthOverride}
        onSave={handleSaveMonthOverrides}
        loading={monthOverridesLoading}
        saving={monthOverridesSaving}
        dirty={monthOverridesDirty}
        schemaError={monthOverridesSchemaError}
        onCopySetupSql={handleCopyMonthOverridesSetupSql}
        onRetrySchemaCheck={() => void reloadMonthOverrides(true)}
      />
      <EditPrayerTimeModal
        row={editingRow}
        year={selectedYear}
        hijriEntry={editingRow ? (hijriCalendar.get(editingRow.day) ?? null) : null}
        onClose={() => setEditingRow(null)}
        onSaved={handleSaved}
        onHijriSaved={handleHijriSaved}
      />
      <EidTimesModal
        open={eidModal}
        onClose={() => setEidModal(false)}
        onSaved={() => fetchEidPrayers().then(setEidPrayers)}
      />
      <CsvImportModal
        open={csvModal}
        onClose={() => setCsvModal(false)}
        month={selectedMonth}
        monthName={MONTHS_FULL[selectedMonth - 1]}
        year={selectedYear}
        onImported={handleCsvImported}
      />
      <Dialog
        open={bulkTimeAdjustmentOpen}
        onOpenChange={(open) => {
          setBulkTimeAdjustmentOpen(open);
          if (!open) setBulkTimePreview(null);
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Bulk Adjust Prayer Times</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="bulk-time-field">Prayer column</Label>
                <select
                  id="bulk-time-field"
                  value={bulkTimeField}
                  onChange={(event) => {
                    setBulkTimeField(event.target.value as keyof PrayerTimeUpdate);
                    setBulkTimePreview(null);
                  }}
                  className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                >
                  {BULK_TIME_FIELDS.map(({ key, label }) => (
                    <option key={key} value={key}>{label}</option>
                  ))}
                </select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="bulk-time-scope">Apply to</Label>
                <select
                  id="bulk-time-scope"
                  value={bulkTimeScope}
                  onChange={(event) => {
                    setBulkTimeScope(event.target.value as 'month' | 'year' | 'all');
                    setBulkTimePreview(null);
                  }}
                  className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                >
                  <option value="month">Selected month ({MONTHS_FULL[selectedMonth - 1]})</option>
                  <option value="year">Selected year ({selectedYear})</option>
                  <option value="all">All stored dates</option>
                </select>
              </div>
            </div>
            <div className="grid grid-cols-[1fr_120px] gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="bulk-time-minutes">Minutes</Label>
                <Input
                  id="bulk-time-minutes"
                  type="number"
                  min="1"
                  max="1440"
                  step="1"
                  value={bulkTimeMinutes}
                  onChange={(event) => {
                    setBulkTimeMinutes(event.target.value);
                    setBulkTimePreview(null);
                  }}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="bulk-time-direction">Adjustment</Label>
                <select
                  id="bulk-time-direction"
                  value={bulkTimeDirection}
                  onChange={(event) => {
                    setBulkTimeDirection(Number(event.target.value) as 1 | -1);
                    setBulkTimePreview(null);
                  }}
                  className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                >
                  <option value={1}>Add (+)</option>
                  <option value={-1}>Subtract (−)</option>
                </select>
              </div>
            </div>
            {bulkTimeScope !== 'month' && (
              <p className="text-xs text-muted-foreground rounded-md bg-muted/50 p-2.5">
                Prayer times are stored as a recurring 12-month schedule without separate year records. “Selected year” and “All stored dates” therefore both apply to the full stored schedule.
              </p>
            )}
            {bulkTimePreview && (
              <div className="rounded-md border p-3 space-y-2">
                <p className="text-sm font-medium">
                  Preview: {bulkTimePreview.entries.length} day(s) will change
                  {bulkTimePreview.skipped > 0 && ` · ${bulkTimePreview.skipped} blank or invalid times skipped`}
                </p>
                <ul className="space-y-1 text-sm text-muted-foreground">
                  {bulkTimePreview.entries.slice(0, 4).map((entry) => (
                    <li key={entry.id} className="flex justify-between gap-3">
                      <span>{MONTHS_SHORT[entry.month - 1]} {entry.day}</span>
                      <span className="font-mono">{entry.before} → {entry.after}</span>
                    </li>
                  ))}
                  {bulkTimePreview.entries.length > 4 && (
                    <li>and {bulkTimePreview.entries.length - 4} more…</li>
                  )}
                </ul>
              </div>
            )}
          </div>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setBulkTimeAdjustmentOpen(false)}>Cancel</Button>
            {bulkTimePreview ? (
              <Button onClick={stageBulkTimeAdjustment} disabled={!canEdit}>
                Add to pending changes
              </Button>
            ) : (
              <Button onClick={previewBulkTimeAdjustment} disabled={!canEdit || isLoading || previewingBulkTimeAdjustment}>
                {previewingBulkTimeAdjustment && <Loader2 size={14} className="mr-2 animate-spin" />}
                {previewingBulkTimeAdjustment ? 'Loading preview...' : 'Preview adjustment'}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
};

export default PrayerTimes;
