import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const MASJIDBOX_BASE_URL = 'https://hub.masjidbox.com/v1/masjid';
const MASJIDBOX_API_KEY = Deno.env.get('MASJIDBOX_API_KEY')?.trim() ?? '';

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function jsonResponse(body: JsonRecord, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function parseClock(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw new Error(`Invalid time value for ${field}.`);
  }
  return value;
}

function parsePrayerTime(value: unknown, field: string) {
  if (!isRecord(value)) throw new Error(`Invalid prayer time for ${field}.`);
  return {
    athan: parseClock(value.athan, `${field}.athan`),
    iqamah: parseClock(value.iqamah, `${field}.iqamah`),
  };
}

async function fetchMasjidboxJson(path: string): Promise<Response> {
  return await fetch(`${MASJIDBOX_BASE_URL}/${path}`, {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${MASJIDBOX_API_KEY}`,
    },
    signal: AbortSignal.timeout(10_000),
  });
}

function parsePrayerSchedule(value: unknown): { date: string; prayers: Record<string, ReturnType<typeof parsePrayerTime>> }[] {
  if (!isRecord(value) || !Array.isArray(value.data)) {
    throw new Error('Invalid monthly prayer-times response.');
  }

  return value.data.map((entry, index) => {
    if (!isRecord(entry) || typeof entry.date !== 'string'
      || !/^\d{4}-\d{2}-\d{2}$/.test(entry.date)
      || !isRecord(entry.prayers)) {
      throw new Error(`Invalid prayer-times schedule entry at index ${index}.`);
    }

    return {
      date: entry.date,
      prayers: Object.fromEntries(
        Object.entries(entry.prayers).map(([name, prayer]) => [
          name,
          parsePrayerTime(prayer, `data[${index}].prayers.${name}`),
        ]),
      ),
    };
  });
}

function parseTimetable(value: unknown, year: number, kind: string): Map<string, Record<string, string | null>> {
  if (!isRecord(value) || !Array.isArray(value.days)) {
    throw new Error(`Invalid ${kind} timetable response.`);
  }

  const timetable = new Map<string, Record<string, string | null>>();
  for (const [index, entry] of value.days.entries()) {
    if (!isRecord(entry) || typeof entry.month !== 'number' || typeof entry.day !== 'number'
      || !Number.isInteger(entry.month) || !Number.isInteger(entry.day)) {
      throw new Error(`Invalid ${kind} timetable entry at index ${index}.`);
    }

    const month = entry.month;
    const day = entry.day;
    const date = new Date(year, month - 1, day);
    if (month < 1 || month > 12 || day < 1 || date.getMonth() + 1 !== month || date.getDate() !== day) {
      throw new Error(`Invalid date in ${kind} timetable entry at index ${index}.`);
    }

    const times = Object.fromEntries(
      Object.entries(entry)
        .filter(([name]) => name !== 'month' && name !== 'day')
        .map(([name, time]) => [name, parseClock(time, `${kind}.days[${index}].${name}`)]),
    );
    timetable.set(`${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`, times);
  }

  return timetable;
}

serve(async (request) => {
  if (request.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (request.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed.' }, 405);
  }

  if (!MASJIDBOX_API_KEY) {
    console.error('[masjidbox-prayer-times] MASJIDBOX_API_KEY is not configured.');
    return jsonResponse({ error: 'Masjidbox API key is not configured on the server.' }, 503);
  }

  let requestBody: unknown = {};
  try {
    requestBody = await request.json();
  } catch {
    return jsonResponse({ error: 'Request body must be valid JSON.' }, 400);
  }
  if (!isRecord(requestBody) || (
    requestBody.period !== undefined
    && requestBody.period !== 'month'
    && requestBody.period !== 'year'
  )) {
    return jsonResponse({ error: 'Unsupported prayer-times request.' }, 400);
  }

  if (requestBody.period === 'month' || requestBody.period === 'year') {
    if (requestBody.period === 'year') {
      const year = requestBody.year;
      if (typeof year !== 'number' || !Number.isInteger(year) || year < 2000 || year > 2100) {
        return jsonResponse({ error: 'Year must be an integer between 2000 and 2100.' }, 400);
      }

      let athanResponse: Response;
      let iqamahResponse: Response;
      try {
        [athanResponse, iqamahResponse] = await Promise.all([
          fetchMasjidboxJson(`timetables/athan/${year}`),
          fetchMasjidboxJson(`timetables/iqamah/${year}`),
        ]);
      } catch (error) {
        console.error('[masjidbox-prayer-times] Yearly timetable request failed:', error);
        return jsonResponse({ error: 'Could not reach Masjidbox. Please try again.' }, 502);
      }

      if (!athanResponse.ok || !iqamahResponse.ok) {
        const status = !athanResponse.ok ? athanResponse.status : iqamahResponse.status;
        console.error('[masjidbox-prayer-times] Yearly timetable request failed:', status);
        return jsonResponse({ error: `Masjidbox yearly timetable request failed (${status}).` }, 502);
      }

      try {
        const [athanPayload, iqamahPayload]: [unknown, unknown] = await Promise.all([
          athanResponse.json(),
          iqamahResponse.json(),
        ]);
        const athan = parseTimetable(athanPayload, year, 'athan');
        const iqamah = parseTimetable(iqamahPayload, year, 'iqamah');
        const dates = [...new Set([...athan.keys(), ...iqamah.keys()])].sort();
        const data = dates.map((date) => {
          const athanTimes = athan.get(date) ?? {};
          const iqamahTimes = iqamah.get(date) ?? {};
          const prayers = [...new Set([...Object.keys(athanTimes), ...Object.keys(iqamahTimes)])];
          return {
            date,
            prayers: Object.fromEntries(prayers.map((name) => [
              name,
              { athan: athanTimes[name] ?? null, iqamah: iqamahTimes[name] ?? null },
            ])),
          };
        });
        return jsonResponse({ data });
      } catch (error) {
        console.error('[masjidbox-prayer-times] Invalid yearly timetable data:', error);
        return jsonResponse({ error: 'Masjidbox returned yearly timetables in an unexpected format.' }, 502);
      }
    }

    let response: Response;
    try {
      response = await fetchMasjidboxJson('prayer-times/monthly');
    } catch (error) {
      console.error('[masjidbox-prayer-times] Monthly request failed:', error);
      const message = error instanceof Error ? error.message : 'Could not reach Masjidbox. Please try again.';
      return jsonResponse({ error: message }, 502);
    }

    if (!response.ok) {
      console.error('[masjidbox-prayer-times] Monthly request failed:', response.status);
      return jsonResponse({ error: `Masjidbox monthly prayer-times request failed (${response.status}).` }, 502);
    }

    try {
      const payload: unknown = await response.json();
      return jsonResponse({ data: parsePrayerSchedule(payload) });
    } catch (error) {
      console.error('[masjidbox-prayer-times] Invalid monthly response:', error);
      return jsonResponse({ error: 'Masjidbox returned monthly prayer times in an unexpected format.' }, 502);
    }
  }

  let prayerResponse: Response;
  let jumuahResponse: Response;
  try {
    [prayerResponse, jumuahResponse] = await Promise.all([
      fetchMasjidboxJson('prayer-times'),
      fetchMasjidboxJson('jumuah-times'),
    ]);
  } catch (error) {
    console.error('[masjidbox-prayer-times] Upstream request failed:', error);
    return jsonResponse({ error: 'Could not reach Masjidbox. Please try again.' }, 502);
  }

  if (!prayerResponse.ok) {
    console.error('[masjidbox-prayer-times] Prayer-times request failed:', prayerResponse.status);
    return jsonResponse({ error: `Masjidbox prayer-times request failed (${prayerResponse.status}).` }, 502);
  }
  if (!jumuahResponse.ok) {
    console.error('[masjidbox-prayer-times] Jumuah-times request failed:', jumuahResponse.status);
    return jsonResponse({ error: `Masjidbox Jumu'ah-times request failed (${jumuahResponse.status}).` }, 502);
  }

  let prayerPayload: unknown;
  let jumuahPayload: unknown;
  try {
    [prayerPayload, jumuahPayload] = await Promise.all([
      prayerResponse.json(),
      jumuahResponse.json(),
    ]);
  } catch (error) {
    console.error('[masjidbox-prayer-times] Invalid JSON from Masjidbox:', error);
    return jsonResponse({ error: 'Masjidbox returned an invalid response.' }, 502);
  }

  try {
    if (!isRecord(prayerPayload) || typeof prayerPayload.date !== 'string'
      || !/^\d{4}-\d{2}-\d{2}$/.test(prayerPayload.date)
      || !isRecord(prayerPayload.prayers)) {
      throw new Error('Invalid prayer-times response.');
    }

    if (!isRecord(jumuahPayload) || !Array.isArray(jumuahPayload.times)) {
      throw new Error('Invalid Jumuah-times response.');
    }

    const prayers = Object.fromEntries(
      Object.entries(prayerPayload.prayers).map(([name, value]) => [
        name,
        parsePrayerTime(value, name),
      ]),
    );
    const jumuahTimes = jumuahPayload.times.map((value, index) =>
      parsePrayerTime(value, `jumuahTimes[${index}]`),
    );

    return jsonResponse({
      date: prayerPayload.date,
      timezone: typeof prayerPayload.timezone === 'string' ? prayerPayload.timezone : null,
      prayers,
      jumuahTimes,
    });
  } catch (error) {
    console.error('[masjidbox-prayer-times] Invalid upstream data:', error);
    return jsonResponse({ error: 'Masjidbox returned prayer times in an unexpected format.' }, 502);
  }
});
