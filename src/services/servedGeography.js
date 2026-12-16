// Single source for the State / District / City lists shown in the web panel AND the mobile app.
//
// Rule (Settings → served geography): a state / district is offered unless it has a row in
// `served_geographies` with is_active = 0. A district is hidden when its state is hidden, and a
// city is hidden when its district or state is hidden.

const pool = require('../config/db');

const ids = (value) => [...new Set(String(value ?? '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0))];

async function servedStates(connection = pool) {
  const [rows] = await connection.query(
    `SELECT s.id, s.name FROM geographic_states s
     LEFT JOIN served_geographies ss ON ss.type = 'state' AND ss.source_id = s.id
     WHERE COALESCE(ss.is_active, 1) = 1 ORDER BY s.name`,
  );
  return rows;
}

async function servedDistricts(stateIds, connection = pool) {
  const list = Array.isArray(stateIds) ? stateIds : ids(stateIds);
  if (!list.length) return [];
  const [rows] = await connection.query(
    `SELECT d.id, d.state_id, d.name FROM geographic_districts d
     LEFT JOIN served_geographies ds ON ds.type = 'district' AND ds.source_id = d.id
     LEFT JOIN served_geographies ss ON ss.type = 'state' AND ss.source_id = d.state_id
     WHERE d.state_id IN (?) AND COALESCE(ds.is_active, 1) = 1 AND COALESCE(ss.is_active, 1) = 1
     ORDER BY d.name`,
    [list],
  );
  return rows;
}

async function servedCities(districtIds, connection = pool) {
  const list = Array.isArray(districtIds) ? districtIds : ids(districtIds);
  if (!list.length) return [];
  const [rows] = await connection.query(
    `SELECT c.id, c.district_id, c.name FROM geographic_cities c
     JOIN geographic_districts d ON d.id = c.district_id
     LEFT JOIN served_geographies ds ON ds.type = 'district' AND ds.source_id = d.id
     LEFT JOIN served_geographies ss ON ss.type = 'state' AND ss.source_id = d.state_id
     WHERE c.district_id IN (?) AND COALESCE(ds.is_active, 1) = 1 AND COALESCE(ss.is_active, 1) = 1
     ORDER BY c.name`,
    [list],
  );
  return rows;
}

// Throws a 422 error when the chosen state / district / city is not offered or does not belong together.
async function assertServedSelection({ stateId, districtId, cityId }, connection = pool) {
  const fail = (message) => { throw Object.assign(new Error(message), { status: 422 }); };
  const s = Number(stateId) || 0, d = Number(districtId) || 0, c = Number(cityId) || 0;
  if (s && !(await servedStates(connection)).some((x) => Number(x.id) === s)) fail('Selected state is not served. Please select a state from the list.');
  if (d) {
    const [[row]] = await connection.query('SELECT state_id FROM geographic_districts WHERE id=?', [d]);
    if (!row) fail('Selected district was not found.');
    if (s && Number(row.state_id) !== s) fail('Selected district does not belong to the selected state.');
    if (!(await servedDistricts([Number(row.state_id)], connection)).some((x) => Number(x.id) === d)) fail('Selected district is not served. Please select a district from the list.');
  }
  if (c) {
    const [[row]] = await connection.query('SELECT district_id FROM geographic_cities WHERE id=?', [c]);
    if (!row) fail('Selected city was not found.');
    if (d && Number(row.district_id) !== d) fail('Selected city does not belong to the selected district.');
  }
}

module.exports = { ids, servedStates, servedDistricts, servedCities, assertServedSelection };
