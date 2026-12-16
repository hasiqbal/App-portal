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
