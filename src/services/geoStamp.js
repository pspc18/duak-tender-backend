// Location stamping for photos uploaded from the mobile app (GPS Map Camera style).
//
// Flow
//   1. The app gets the device's CURRENT location every time a photo is captured or picked from
//      the gallery, and sends it with the upload as `geo_stamps` (JSON) – each file part is named
//      `geo-<id>__<original name>` so every photo gets its own location + time.
//   2. `withGeoStamp(multerInstance)` runs right after multer on every mobile upload route:
//        - strips the `geo-<id>__` prefix (so the rest of the code sees the normal file name)
//        - looks up the address for free from OpenStreetMap (Nominatim) – cached + rate limited
//        - draws a small map from free OpenStreetMap tiles with a pin at the exact point
//        - burns the box (map + address + Lat/Long + date-time) into the bottom of the photo
//        - saves the metadata in `upload_geo_stamps`
//   3. Never blocks an upload: if anything fails (no internet, sharp missing, odd image) the
//      original file is kept and the metadata is still saved.
//
// Only free services are used: OpenStreetMap Nominatim (reverse geocoding) and the OSM tile server.
// Both need a real User-Agent and low request volume – handled by caching and a 1 request/second queue.
// Image processing uses `sharp` (npm install sharp). Without it photos are uploaded unstamped.

const fs = require('fs');
const path = require('path');
const pool = require('../config/db');

let sharp = null;
let sharpChecked = false;
function getSharp() {
  if (!sharpChecked) {
    sharpChecked = true;
    try {
      sharp = require('sharp');
      sharp.cache(false);
    } catch {
      console.warn('[geoStamp] "sharp" is not installed – photos are saved without the location stamp. Run: npm install sharp');
    }
  }
  return sharp;
}

const USER_AGENT = process.env.GEO_STAMP_USER_AGENT || 'DuakEnergyCRM/1.0 (location stamping for field photos; contact: admin@duakenergy.com)';
const NOMINATIM_URL = process.env.NOMINATIM_URL || 'https://nominatim.openstreetmap.org/reverse';
const TILE_URL = process.env.OSM_TILE_URL || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const TIME_ZONE = process.env.GEO_STAMP_TIME_ZONE || 'Asia/Kolkata';
const MAP_ZOOM = 16;
const IMAGE_RE = /\.(jpe?g|png|webp)$/i;
const PREFIX_RE = /^geo-([a-z0-9]{4,40})__/i;
const MAX_UPLOAD_IMAGE_BYTES = 2 * 1024 * 1024;

// ---------------------------------------------------------------- helpers
const xml = (s) => String(s ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));

function validNumber(value, min, max) {
  const n = Number(value);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

function parseStamps(raw) {
  if (!raw) return {};
  const text = Array.isArray(raw) ? raw[raw.length - 1] : raw;
  if (typeof text !== 'string' || text.length > 200000) return {};
  try {
    const obj = JSON.parse(text);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
  } catch {
    return {};
  }
}

function cleanGeo(entry, fallbackGeo) {
  const src = entry && typeof entry === 'object' ? entry : fallbackGeo;
  if (!src) return null;
  const latitude = validNumber(src.latitude ?? src.lat, -90, 90);
  const longitude = validNumber(src.longitude ?? src.lng ?? src.lon, -180, 180);
  if (latitude === null || longitude === null || (latitude === 0 && longitude === 0)) return null;
  let capturedAt = new Date(src.captured_at || src.capturedAt || Date.now());
  // device clock wildly off → use server time
  if (Number.isNaN(capturedAt.getTime()) || Math.abs(capturedAt.getTime() - Date.now()) > 2 * 24 * 3600 * 1000) capturedAt = new Date();
  const accuracy = validNumber(src.accuracy, 0, 100000);
  const source = ['camera', 'gallery'].includes(String(src.source)) ? String(src.source) : 'unknown';
  return { latitude, longitude, accuracy, capturedAt, source };
}

function allFiles(req) {
  if (Array.isArray(req.files)) return req.files;
  const list = [];
  if (req.files && typeof req.files === 'object') Object.values(req.files).forEach((v) => list.push(...(Array.isArray(v) ? v : [v])));
  if (req.file) list.push(req.file);
  return list;
}

function withTimeout(ms) {
  return typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined;
}

// ---------------------------------------------------------------- reverse geocoding (free: OSM Nominatim)
const addressCache = new Map();
let nominatimChain = Promise.resolve();
let lastNominatimAt = 0;

function cacheSet(map, key, value, max = 500) {
  if (map.size >= max) map.delete(map.keys().next().value);
  map.set(key, value);
}

function formatAddress(data) {
  const a = data?.address || {};
  const city = a.city || a.town || a.village || a.suburb || a.municipality || a.county || a.state_district || '';
  const title = [city, a.state, a.country].filter(Boolean).filter((v, i, arr) => arr.indexOf(v) === i).join(', ');
  const parts = [
    a.house_number, a.road || a.pedestrian || a.footway, a.neighbourhood || a.quarter, a.suburb,
    a.village || a.town || a.city, a.state_district || a.county, a.state, a.postcode, a.country,
  ].filter(Boolean).filter((v, i, arr) => arr.indexOf(v) === i);
  return { title: title || 'Location', full: parts.join(', ') || data?.display_name || '' };
}

async function reverseGeocode(lat, lng) {
  const key = `${lat.toFixed(4)},${lng.toFixed(4)}`;
  if (addressCache.has(key)) return addressCache.get(key);
  // Nominatim usage policy: max 1 request/second, so requests are queued
  const run = nominatimChain.then(async () => {
    if (addressCache.has(key)) return addressCache.get(key);
    const wait = 1100 - (Date.now() - lastNominatimAt);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastNominatimAt = Date.now();
    try {
      const url = `${NOMINATIM_URL}?format=jsonv2&addressdetails=1&zoom=18&lat=${lat}&lon=${lng}`;
      const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'en' }, signal: withTimeout(6000) });
      if (!res.ok) return null;
      const result = formatAddress(await res.json());
      cacheSet(addressCache, key, result);
      return result;
    } catch {
      return null;
    }
  });
  nominatimChain = run.catch(() => null);
  return run;
}

// ---------------------------------------------------------------- map thumbnail (free: OSM tiles)
const tileCache = new Map();
async function fetchTile(z, x, y) {
  const n = 2 ** z;
  const tx = ((x % n) + n) % n;
  if (y < 0 || y >= n) return null;
  const key = `${z}/${tx}/${y}`;
  if (tileCache.has(key)) return tileCache.get(key);
  try {
    const url = TILE_URL.replace('{z}', z).replace('{x}', tx).replace('{y}', y);
    const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: withTimeout(6000) });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    cacheSet(tileCache, key, buf, 300);
    return buf;
  } catch {
    return null;
  }
}

async function buildMap(lat, lng, size) {
  const s = getSharp();
  if (!s) return null;
  const n = 2 ** MAP_ZOOM;
  const latRad = (lat * Math.PI) / 180;
  const px = ((lng + 180) / 360) * n * 256;
  const py = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n * 256;
  const left = Math.round(px - 128);
  const top = Math.round(py - 128);
  const x0 = Math.floor(left / 256);
  const y0 = Math.floor(top / 256);
  const tiles = await Promise.all([[0, 0], [1, 0], [0, 1], [1, 1]].map(async ([dx, dy]) => ({
    dx, dy, buf: await fetchTile(MAP_ZOOM, x0 + dx, y0 + dy),
  })));
  if (tiles.some((t) => !t.buf)) return null;
  const mosaic = await s({ create: { width: 512, height: 512, channels: 3, background: '#e5e7eb' } })
    .composite(tiles.map((t) => ({ input: t.buf, left: t.dx * 256, top: t.dy * 256 })))
    .png().toBuffer();
  const pin = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256">
    <circle cx="128" cy="128" r="26" fill="#dc2626" fill-opacity="0.18"/>
    <path d="M128 128 C118 112 108 102 108 90 A20 20 0 0 1 148 90 C148 102 138 112 128 128 Z" fill="#dc2626" stroke="#ffffff" stroke-width="3"/>
    <circle cx="128" cy="90" r="7" fill="#ffffff"/></svg>`);
  const window256 = await s(mosaic)
    .extract({ left: left - x0 * 256, top: top - y0 * 256, width: 256, height: 256 })
    .png().toBuffer();
  const withPin = await s(window256).composite([{ input: pin }]).png().toBuffer();
  return s(withPin).resize(size, size).png().toBuffer();
}

// ---------------------------------------------------------------- text layout
function wrapText(text, maxChars, maxLines) {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (next.length > maxChars && line) {
      lines.push(line);
      line = word;
      if (lines.length === maxLines) break;
    } else line = next;
  }
  if (lines.length < maxLines && line) lines.push(line);
  else if (lines.length === maxLines && line && !lines.includes(line)) {
    lines[maxLines - 1] = `${lines[maxLines - 1].replace(/[,\s]+$/, '')}…`;
  }
  return lines.map((l) => (l.length > maxChars + 2 ? `${l.slice(0, maxChars)}…` : l));
}

function formatDateTime(date) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIME_ZONE, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true, weekday: 'long',
  }).formatToParts(date).reduce((acc, p) => ({ ...acc, [p.type]: p.value }), {});
  const offset = new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE, timeZoneName: 'longOffset' })
    .formatToParts(date).find((p) => p.type === 'timeZoneName')?.value || 'GMT';
  return `${parts.weekday}, ${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute} ${String(parts.dayPeriod || '').toUpperCase()} ${offset.replace('GMT', 'GMT ')}`.replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------- stamping
async function stampImage(filePath, geo, address) {
  const s = getSharp();
  if (!s) return false;
  const input = fs.readFileSync(filePath);
  // apply EXIF rotation first so the stamp is at the visual bottom
  const base = s(input, { failOn: 'none' }).rotate();
  const meta = await base.metadata();
  let { width, height } = meta;
  if ([5, 6, 7, 8].includes(meta.orientation)) [width, height] = [height, width];
  if (!width || !height || width < 200 || height < 200) return false;

  const maxSide = 1600;
  const scaleDown = Math.min(1, maxSide / Math.max(width, height));
  const W = Math.round(width * scaleDown);
  const H = Math.round(height * scaleDown);

  const unit = Math.max(W, H * 0.75) / 100; // 1% of the (portrait-safe) width
  const margin = Math.round(unit * 2);
  const boxW = W - margin * 2;
  const pad = Math.round(unit * 1.4);
  const titleSize = Math.max(14, Math.round(unit * 3.1));
  const textSize = Math.max(11, Math.round(unit * 2.35));
  const lineGap = Math.round(textSize * 1.38);
  const maxMap = Math.round(Math.min(boxW * 0.24, unit * 22));

  // address wraps differently with / without the map, so measure with the map first
  const title = address?.title || 'GPS Location';
  const latLng = `Lat ${geo.latitude.toFixed(6)}°   Long ${geo.longitude.toFixed(6)}°${geo.accuracy ? `   (±${Math.round(geo.accuracy)} m)` : ''}`;
  const layout = (withMap) => {
    const textX = withMap ? pad + maxMap + pad : pad;
    const textW = boxW - textX - pad;
    const charsPerLine = Math.max(18, Math.floor(textW / (textSize * 0.54)));
    const addressLines = address?.full ? wrapText(address.full, charsPerLine, 3) : [];
    const lines = [...addressLines, latLng, formatDateTime(geo.capturedAt)].map((t) => ({ t, size: textSize, weight: 400 }));
    const textBlockH = Math.round(titleSize * 1.5) + lines.length * lineGap + Math.round(textSize * 0.4);
    return { textX, lines, textBlockH };
  };
  let { textX, lines, textBlockH } = layout(true);
  const mapSize = Math.max(Math.round(unit * 12), Math.min(maxMap, textBlockH));
  const mapImg = await buildMap(geo.latitude, geo.longitude, mapSize).catch(() => null);
  if (!mapImg) ({ textX, lines, textBlockH } = layout(false));
  else textX = pad + mapSize + pad;
  const boxH = Math.max(mapImg ? mapSize + pad * 2 : 0, textBlockH + pad * 2);
  const footerH = boxH + margin * 2;
  const boxTop = H + margin;

  let y = pad + titleSize;
  const textSvg = [`<text x="${textX}" y="${y}" font-size="${titleSize}" font-weight="700" fill="#ffffff">${xml(title)}</text>`];
  y += Math.round(titleSize * 0.5);
  for (const line of lines) {
    y += lineGap;
    textSvg.push(`<text x="${textX}" y="${y}" font-size="${line.size}" font-weight="${line.weight}" fill="#f3f4f6">${xml(line.t)}</text>`);
  }
  const badgeSize = Math.max(9, Math.round(unit * 1.6));
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${boxW}" height="${boxH}">
    <rect x="0" y="0" width="${boxW}" height="${boxH}" rx="${Math.round(unit * 1.4)}" fill="#000000" fill-opacity="0.72"/>
    <g font-family="Arial, Helvetica, 'DejaVu Sans', 'Liberation Sans', sans-serif">${textSvg.join('')}
      <text x="${boxW - pad}" y="${boxH - Math.round(pad * 0.6)}" font-size="${badgeSize}" fill="#fbbf24" text-anchor="end">Duak Energy Pvt. Ltd.</text>
    </g></svg>`);

  const overlays = [{ input: svg, left: margin, top: boxTop }];
  if (mapImg) {
    const radius = Math.round(unit * 0.8);
    const mask = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${mapSize}" height="${mapSize}"><rect width="${mapSize}" height="${mapSize}" rx="${radius}" fill="#fff"/></svg>`);
    const roundedMap = await s(mapImg).composite([{ input: mask, blend: 'dest-in' }]).png().toBuffer();
    overlays.push({ input: roundedMap, left: margin + pad, top: boxTop + Math.round((boxH - mapSize) / 2) });
  }

  let pipeline = s(input, { failOn: 'none' }).rotate();
  if (scaleDown < 1) pipeline = pipeline.resize(W, H);
  const ext = path.extname(filePath).toLowerCase();
  // Extend canvas below the photo so the location stamp never covers form/photo content
  const resized = await pipeline
    .extend({ bottom: footerH, background: { r: 15, g: 23, b: 42, alpha: 1 } })
    .toBuffer();
  const buffer = await fitBufferUnderLimit(s, resized, ext, MAX_UPLOAD_IMAGE_BYTES, overlays);
  if (!buffer) return false;
  fs.writeFileSync(filePath, buffer);
  return buffer.length;
}

async function encodeMatchedFormat(pipeline, ext, quality) {
  if (ext === '.png') {
    return pipeline.png({ compressionLevel: 9, palette: true, quality }).toBuffer();
  }
  if (ext === '.webp') {
    return pipeline.webp({ quality }).toBuffer();
  }
  return pipeline.jpeg({ quality, mozjpeg: false }).toBuffer();
}

async function fitBufferUnderLimit(s, baseInput, ext, maxBytes = MAX_UPLOAD_IMAGE_BYTES, compositeOverlays = null) {
  const meta = await s(baseInput).metadata();
  const baseSide = Math.max(meta.width || 0, meta.height || 0) || 1600;
  let lastBuf = null;
  for (const side of [1600, 1200, 900, 700, 540]) {
    for (const q of [82, 68, 54]) {
      let pipeline = s(baseInput);
      if (compositeOverlays) pipeline = pipeline.composite(compositeOverlays);
      if (baseSide > side && !(compositeOverlays && side === 1600)) {
        const composed = compositeOverlays ? await pipeline.toBuffer() : baseInput;
        pipeline = s(composed).resize({ width: side, height: side, fit: 'inside', withoutEnlargement: true });
      }
      const buf = await encodeMatchedFormat(pipeline, ext, q);
      lastBuf = buf;
      if (buf.length <= maxBytes) return buf;
    }
  }
  return lastBuf;
}

async function ensureImageUnderLimit(filePath, maxBytes = MAX_UPLOAD_IMAGE_BYTES) {
  if (!filePath || !IMAGE_RE.test(filePath) || !fs.existsSync(filePath)) return null;
  const stat = fs.statSync(filePath);
  if (stat.size <= maxBytes) return stat.size;
  const s = getSharp();
  if (!s) return stat.size;
  const input = await s(fs.readFileSync(filePath), { failOn: 'none' }).rotate().toBuffer();
  const ext = path.extname(filePath).toLowerCase();
  const buf = await fitBufferUnderLimit(s, input, ext, maxBytes, null);
  if (buf && buf.length < stat.size) {
    fs.writeFileSync(filePath, buf);
    return buf.length;
  }
  return stat.size;
}

// ---------------------------------------------------------------- DB metadata
let tableReady = null;
function ensureTable() {
  if (!tableReady) {
    tableReady = pool.query(`CREATE TABLE IF NOT EXISTS upload_geo_stamps (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      file_path VARCHAR(500) NOT NULL,
      original_name VARCHAR(255) NULL,
      field_name VARCHAR(120) NULL,
      route VARCHAR(160) NULL,
      lead_id BIGINT UNSIGNED NULL,
      user_id BIGINT UNSIGNED NULL,
      latitude DECIMAL(10,7) NOT NULL,
      longitude DECIMAL(10,7) NOT NULL,
      accuracy_m DECIMAL(10,2) NULL,
      address VARCHAR(700) NULL,
      source VARCHAR(20) NULL,
      captured_at DATETIME NOT NULL,
      stamped TINYINT(1) NOT NULL DEFAULT 0,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_geo_stamp_lead (lead_id),
      INDEX idx_geo_stamp_file (file_path(191))
    ) ENGINE=InnoDB`).catch((err) => {
      tableReady = null;
      throw err;
    });
  }
  return tableReady;
}

function relativePath(filePath) {
  const uploads = path.resolve(__dirname, '../../uploads');
  const rel = path.relative(uploads, path.resolve(filePath)).split(path.sep).join('/');
  return rel.startsWith('..') ? filePath : `uploads/${rel}`;
}

function mysqlDate(date) {
  // stored in server local time like the rest of the app
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}

async function saveMetadata(req, file, geo, address, stamped) {
  try {
    await ensureTable();
    const leadId = Number(req.body?.lead_id || req.params?.id || 0);
    await pool.query(
      `INSERT INTO upload_geo_stamps (file_path,original_name,field_name,route,lead_id,user_id,latitude,longitude,accuracy_m,address,source,captured_at,stamped)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [relativePath(file.path), String(file.originalname || '').slice(0, 255), String(file.fieldname || '').slice(0, 120),
        String(req.originalUrl || req.path || '').split('?')[0].slice(0, 160), Number.isInteger(leadId) && leadId > 0 ? leadId : null,
        req.user?.id || null, geo.latitude, geo.longitude, geo.accuracy, address ? [address.title, address.full].filter(Boolean).join(' | ').slice(0, 700) : null,
        geo.source, mysqlDate(geo.capturedAt), stamped ? 1 : 0],
    );
  } catch (err) {
    console.warn('[geoStamp] metadata not saved:', err.message);
  }
}

function isCircleUser(user) {
  const code = String(user?.role_code || user?.role?.code || '').trim().toUpperCase();
  return code === 'STATE_DISTRIBUTOR' || code === 'DISTRICT_DISTRIBUTOR';
}

// ---------------------------------------------------------------- middleware
async function processRequest(req) {
  const files = allFiles(req);
  if (!files.length) return;
  const stamps = parseStamps(req.body?.geo_stamps);
  if (req.body && 'geo_stamps' in req.body) delete req.body.geo_stamps;

  // Circle logins save uploaded files directly without any GPS location stamping
  if (isCircleUser(req.user)) {
    for (const file of files) {
      const match = PREFIX_RE.exec(String(file.originalname || ''));
      if (match) {
        file.originalname = file.originalname.slice(match[0].length) || 'photo.jpg';
      }
      if (file.path && IMAGE_RE.test(file.path)) {
        try {
          const updatedSize = await ensureImageUnderLimit(file.path);
          if (updatedSize) file.size = updatedSize;
        } catch (err) {
          console.warn('[geoStamp] Circle size reduction skipped:', err.message);
        }
      }
    }
    return;
  }

  const jobs = [];
  for (const file of files) {
    const match = PREFIX_RE.exec(String(file.originalname || ''));
    let entry;
    if (match) {
      file.originalname = file.originalname.slice(match[0].length) || 'photo.jpg';
      entry = stamps[match[1]];
    } else {
      // photo already stamped on the phone: location sent as metadata by file name
      entry = stamps[String(file.originalname || '')];
      if (!entry) {
        if (file.path && IMAGE_RE.test(file.path)) {
          jobs.push(
            ensureImageUnderLimit(file.path)
              .then((sz) => {
                if (sz) file.size = sz;
              })
              .catch(() => {})
          );
        }
        continue;
      }
    }
    const geo = cleanGeo(entry);
    if (!geo || !file.path) continue;
    const alreadyStamped = entry && entry.stamped === true;
    const isImage = (String(file.mimetype || '').startsWith('image/') || IMAGE_RE.test(file.originalname)) && IMAGE_RE.test(file.path);
    jobs.push((async () => {
      const address = await reverseGeocode(geo.latitude, geo.longitude);
      let stamped = alreadyStamped;
      if (isImage && !alreadyStamped) {
        try {
          const newSize = await stampImage(file.path, geo, address);
          if (newSize) {
            stamped = true;
            file.size = newSize;
          }
        } catch (err) {
          console.warn('[geoStamp] stamping failed, original kept:', err.message);
        }
      } else if (isImage && file.path) {
        try {
          const sz = await ensureImageUnderLimit(file.path);
          if (sz) file.size = sz;
        } catch (_) {}
      }
      file.geo = { latitude: geo.latitude, longitude: geo.longitude, address: address?.full || null, captured_at: geo.capturedAt.toISOString(), stamped };
      await saveMetadata(req, file, geo, address, stamped);
    })());
  }
  await Promise.all(jobs);
}

function geoStampMiddleware(req, _res, next) {
  processRequest(req).then(() => next(), (err) => {
    console.warn('[geoStamp] skipped:', err.message);
    next();
  });
}

// Wrap a multer instance so every .any()/.single()/.array()/.fields() also stamps the photos.
function withGeoStamp(multerInstance) {
  const wrapped = Object.create(multerInstance);
  for (const method of ['any', 'single', 'array', 'fields', 'none']) {
    if (typeof multerInstance[method] === 'function') {
      wrapped[method] = (...args) => [multerInstance[method](...args), geoStampMiddleware];
    }
  }
  return wrapped;
}

module.exports = { withGeoStamp, geoStampMiddleware, stampImage, reverseGeocode, formatAddress, formatDateTime, cleanGeo, ensureTable };
