// api/stream.js — Vercel Edge Function (no caching, minimum overhead)
// GET /api/stream?id=<track_id>[&quality=high|medium|low|auto]

export const config = { runtime: 'edge' };

const KEY_STR      = 'gy1t#b@jl(b$wtme';
const IV_STR       = 'xC4dmVJAq14BfntX';
const HLS_BASE_URL = 'https://vodhlsgaana-ebw.akamaized.net/';
const USER_AGENT   = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';

const TE      = new TextEncoder();
const IV      = TE.encode(IV_STR);
const ZERO_IV = new Uint8Array(16);

const RESP_HEADERS = {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'cache-control': 'no-store, max-age=0',
};

const API_HEADERS = {
    'accept': 'application/json, text/plain, */*',
    'user-agent': USER_AGENT,
    'origin': 'https://gaana.com',
    'referer': 'https://gaana.com/',
    'deviceType': 'GaanaWebsiteApp',
    'appVersion': 'V6',
    'gaanaAppVersion': 'gaanaAndroid-8.60.2',
    'COUNTRY': 'IN',
};

// cache CryptoKey per isolate (not the response — just the key object)
let _keyPromise = null;
function getKey() {
    if (!_keyPromise) {
        _keyPromise = crypto.subtle.importKey(
            'raw', TE.encode(KEY_STR), { name: 'AES-CBC' }, false, ['encrypt', 'decrypt']
        );
    }
    return _keyPromise;
}

// AES-128-CBC decrypt with zero padding (mirrors OpenSSL OPENSSL_ZERO_PADDING).
async function decryptRaw(ct, key) {
    if (!ct.length || (ct.length & 15)) return new Uint8Array(0);
    const lastBlock = ct.subarray(ct.length - 16);
    const dExtra = new Uint8Array(16);
    for (let i = 0; i < 16; i++) dExtra[i] = 16 ^ lastBlock[i];
    const encBuf = new Uint8Array(await crypto.subtle.encrypt(
        { name: 'AES-CBC', iv: ZERO_IV }, key, dExtra
    ));
    const combined = new Uint8Array(ct.length + 16);
    combined.set(ct);
    combined.set(encBuf.subarray(0, 16), ct.length);
    return new Uint8Array(await crypto.subtle.decrypt(
        { name: 'AES-CBC', iv: IV }, key, combined
    ));
}

function b64decode(str) {
    str = str.replace(/\s+/g, '');
    const mod = str.length & 3;
    if (mod === 1) return null;
    if (mod === 2) str += '==';
    else if (mod === 3) str += '=';
    try {
        const bin = atob(str);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
    } catch { return null; }
}

// decrypt a Gaana "message" string -> HLS path
async function resolveMessage(msg, key) {
    const sp = String(msg);
    const offset = sp.charCodeAt(0) - 48;
    if (offset < 0 || offset > 9) return null;
    const ct = b64decode(sp.slice(offset + 16));
    if (!ct || !ct.length) return null;
    const plain = await decryptRaw(ct, key);

    let hlsIdx = -1;
    for (let i = 0, end = plain.length - 4; i <= end; i++) {
        if (plain[i] === 0x68 && plain[i+1] === 0x6c && plain[i+2] === 0x73 && plain[i+3] === 0x2f) {
            hlsIdx = i;
            break;
        }
    }
    if (hlsIdx === -1) return null;

    let path = '';
    for (let i = hlsIdx; i < plain.length; i++) {
        const c = plain[i];
        if (c < 0x20 || c > 0x7e) break;
        path += String.fromCharCode(c);
    }
    return path || null;
}

const fail = (status, error) => new Response(
    JSON.stringify({ success: false, error }),
    { status, headers: RESP_HEADERS }
);

export default async function handler(req) {
    const u = new URL(req.url);
    const trackId = u.searchParams.get('id');
    if (!trackId) return fail(400, 'missing id');
    const quality = u.searchParams.get('quality') || 'high';

    // ---- 1. track_id -> seokey via apiv2 ----
    let seokey;
    try {
        const infoRes = await fetch(
            'https://apiv2.gaana.com/track/info?track_id=' + encodeURIComponent(trackId),
            { headers: API_HEADERS, cache: 'no-store' }
        );
        const info = await infoRes.json();
        seokey = info?.seokey;
    } catch (e) {
        return fail(502, 'info: ' + (e?.message || 'fail'));
    }
    if (!seokey) return fail(502, 'no seokey');

    // ---- 2. seokey -> song_detail (urls) ----
    let track;
    try {
        const detailUrl = 'https://api.gaana.com/?request_type=web&st=hls&pkc=true'
            + '&type=song&subtype=song_detail'
            + '&seokey=' + encodeURIComponent(seokey)
            + '&limit=0,1';
        const detailRes = await fetch(detailUrl, { headers: API_HEADERS, cache: 'no-store' });
        const detail = await detailRes.json();
        track = detail?.tracks?.[0];
    } catch (e) {
        return fail(502, 'detail: ' + (e?.message || 'fail'));
    }
    if (!track || !track.urls) return fail(502, 'no urls');

    // ---- 3. pick quality (fallback order) ----
    const urls = track.urls;
    const q = urls[quality] ? quality
        : urls.high ? 'high'
        : urls.medium ? 'medium'
        : urls.auto ? 'auto'
        : Object.keys(urls)[0];
    const chosen = q && urls[q];
    if (!chosen || !chosen.message) return fail(502, 'no stream message');

    // ---- 4. decrypt ----
    let path;
    try {
        path = await resolveMessage(chosen.message, await getKey());
    } catch (e) {
        return fail(502, 'decrypt: ' + (e?.message || 'fail'));
    }
    if (!path) return fail(502, 'no hls path');

    // ---- 5. respond ----
    return new Response(
        '{"success":true'
        + ',"track_id":' + JSON.stringify(trackId)
        + ',"seokey":' + JSON.stringify(seokey)
        + ',"quality":' + JSON.stringify(q)
        + ',"hls_url":' + JSON.stringify(HLS_BASE_URL + path)
        + ',"bit_rate":' + JSON.stringify(chosen.bitRate || '')
        + ',"track_title":' + JSON.stringify(track.track_title || '')
        + ',"track_format":"mp4_aac"'
        + '}',
        { status: 200, headers: RESP_HEADERS }
    );
}
