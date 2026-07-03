'use strict';

const COMMANDS = {
  Power: { id: 34, type: 'onoff40' },
  Temperature: { id: 42, type: 'temperature' },
  Power_Level: { id: 36, type: 'int' },
  Fan_State: { id: 37, type: 'int' },
  DuctedFan1: { id: 38, type: 'int' },
  DuctedFan2: { id: 39, type: 'int' },
  Eco_Mode: { id: 41, type: 'onoff' },
  Silent_Mode: { id: 45, type: 'onoff' },
  Active_Mode: { id: 35, type: 'onoff' },
  Control_Mode: { id: 40, type: 'onoff' },
  Reset_Alarm: { id: 1, type: 'fixed:255' },
  Reset_Active: { id: 2, type: 'fixed:255' }
};

function buildCommandString(name, rawValue) {
  if (!Object.prototype.hasOwnProperty.call(COMMANDS, name)) return null;
  const cmd = COMMANDS[name];
  const strVal = String(rawValue).toUpperCase();
  let vNum;

  if (['ON', '1', 'TRUE'].includes(strVal)) vNum = 1;
  else if (['OFF', '0', 'FALSE'].includes(strVal)) vNum = 0;
  else {
    vNum = Number.parseFloat(rawValue);
    if (Number.isNaN(vNum)) return null;
  }

  let writeVal;
  if (cmd.type === 'temperature') writeVal = Math.round(vNum * 2);
  else if (cmd.type === 'onoff40') writeVal = vNum === 1 ? 1 : 40;
  else if (cmd.type === 'onoff') writeVal = vNum === 1 ? 1 : 0;
  else if (cmd.type === 'int') writeVal = Math.round(vNum);
  else if (cmd.type.startsWith('fixed:')) writeVal = Number.parseInt(cmd.type.split(':')[1], 10);
  else writeVal = Math.round(vNum);

  return `C|WriteParametri|${cmd.id}|${writeVal}`;
}

module.exports = { COMMANDS, buildCommandString };
