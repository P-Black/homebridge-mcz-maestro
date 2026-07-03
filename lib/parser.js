'use strict';

const STOVE_STATES = {
  0: 'Off', 1: 'Cold/Hot Control', 2: 'Cold Cleaning', 3: 'Cold Pellet Load', 4: 'Cold Ignition 1',
  5: 'Cold Ignition 2', 6: 'Hot Cleaning', 7: 'Hot Pellet Load', 8: 'Hot Ignition 1', 9: 'Hot Ignition 2',
  10: 'Stabilization', 11: 'Power 1', 12: 'Power 2', 13: 'Power 3', 14: 'Power 4', 15: 'Power 5',
  30: 'Diagnostics', 31: 'On', 40: 'Shutting Down', 41: 'Cooling', 45: 'Auto Eco', 46: 'Standby',
  50: 'Error A01 - Ignition Failed', 51: 'Error A02 - No Flame', 52: 'Error A03 - Tank Overheating',
  53: 'Error A04 - Fumes Temperature Too High', 54: 'Error A05 - Duct Obstruction / Wind',
  55: 'Error A06 - Insufficient Draft', 56: 'Error A09 - Fumes Probe Fault', 57: 'Error A11 - Gearmotor Fault',
  58: 'Error A13 - Motherboard Temperature Too High', 59: 'Error A14 - Active Defect',
  64: 'Error A22 - Ambient Probe Fault', 69: 'Waiting for safety alarms'
};
const FAN_STATES = { 0: 'Disabled', 1: 'Level 1', 2: 'Level 2', 3: 'Level 3', 4: 'Level 4', 5: 'Level 5', 6: 'Automatic' };

function hexToInt(parts, pos) {
  const s = parts[pos];
  if (s === undefined || s === null || s === '') return null;
  const v = Number.parseInt(s, 16);
  return Number.isNaN(v) ? null : v;
}
function hexToTemp(parts, pos) {
  const v = hexToInt(parts, pos);
  if (v === null || v >= 0xfc) return null;
  const temp = v / 2.0;
  if (!Number.isFinite(temp) || temp < -20 || temp > 130) return null;
  return temp;
}

function parseTelemetry(raw) {
  const parts = String(raw || '').split('|');
  const stateRaw = hexToInt(parts, 1);
  const powerRaw = hexToInt(parts, 29);
  const looksLikeTelemetry = parts.length >= 27 && stateRaw !== null && stateRaw >= 0 && stateRaw <= 100;
  if (!looksLikeTelemetry) {
    return {
      raw,
      ignored: true,
      reason: `not telemetry or invalid state code: ${stateRaw}` ,
      updatedAt: new Date().toISOString()
    };
  }
  return {
    raw,
    ignored: false,
    stateRaw,
    state: STOVE_STATES[stateRaw] || `Unknown state ${stateRaw}`,
    inError: stateRaw >= 50 && Object.prototype.hasOwnProperty.call(STOVE_STATES, stateRaw),
    active: stateRaw > 0 && stateRaw < 50 && stateRaw !== 40 && stateRaw !== 41 && stateRaw !== 46,
    automaticMode: !(stateRaw >= 11 && stateRaw <= 15),
    fanAmbient: FAN_STATES[hexToInt(parts, 2)] || null,
    fanDucted1: FAN_STATES[hexToInt(parts, 3)] || null,
    fanDucted2: FAN_STATES[hexToInt(parts, 4)] || null,
    fumesTemperature: hexToInt(parts, 5),
    currentTemperature: hexToTemp(parts, 6),
    targetTemperature: hexToTemp(parts, 26),
    boardTemperature: hexToTemp(parts, 28),
    eco: Boolean(hexToInt(parts, 23)),
    silent: Boolean(hexToInt(parts, 24)),
    powerLevel: powerRaw >= 11 && powerRaw <= 15 ? powerRaw - 10 : null,
    updatedAt: new Date().toISOString()
  };
}

module.exports = { parseTelemetry };
