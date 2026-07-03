'use strict';

const EventEmitter = require('events');
const { io } = require('socket.io-client');
const { parseTelemetry } = require('./parser');
const { buildCommandString } = require('./commands');

class MczClient extends EventEmitter {
  constructor(log, options) {
    super();
    this.log = log;
    this.server = options.server || 'http://app.mcz.it:9000';
    this.serialNumber = String(options.serialNumber || '').trim();
    this.macAddress = String(options.macAddress || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
    this.pollInterval = Number.parseInt(options.pollInterval || 30, 10);
    this.timeout = Number.parseInt(options.timeout || 10000, 10);
    this.socket = null;
    this.pollTimer = null;
    this.lastState = null;
    this.debug = !!options.debug;
  }

  connect() {
    if (!this.serialNumber || !this.macAddress) {
      this.log.error('[MCZ] serialNumber and macAddress are required.');
      return;
    }
    if (this.socket && this.socket.connected) return;

    this.log.info(`[MCZ] Connecting to ${this.server} for stove ${this.serialNumber}`);
    this.socket = io(this.server, {
      transports: ['websocket'],
      reconnection: true,
      reconnectionDelay: 5000,
      reconnectionDelayMax: 30000,
      timeout: this.timeout
    });

    this.socket.on('connect', () => {
      try {
        this.log.info('[MCZ] Connected. Joining stove channel.');
        const joinPayload = {
          serialNumber: this.serialNumber,
          macAddress: this.macAddress,
          type: 'Android-App'
        };
        this.debugLog(`Join payload: ${safeStringify(joinPayload)}`);
        this.socket.emit('join', joinPayload);
        this.debugLog('Join payload sent. Requesting stove info.');
        this.requestInfo();
        if (this.pollInterval > 0) {
          clearInterval(this.pollTimer);
          this.pollTimer = setInterval(() => this.requestInfo(), this.pollInterval * 1000);
        }
        this.emit('connect');
      } catch (err) {
        this.log.error(`[MCZ] Error during connect/join: ${err && err.stack ? err.stack : err}`);
      }
    });

    this.socket.on('disconnect', (reason) => {
      this.log.warn(`[MCZ] Disconnected: ${reason}`);
      clearInterval(this.pollTimer);
      this.pollTimer = null;
      this.emit('disconnect', reason);
    });

    this.socket.on('connect_error', (err) => {
      this.log.error(`[MCZ] Connection error: ${err.message}`);
      this.emit('error', err);
    });

    if (this.socket.onAny) {
      this.socket.onAny((eventName, ...args) => {
        this.debugLog(`Socket event: ${eventName} ${safeStringify(args)}`);
      });
    }

    this.socket.on('error', (err) => {
      this.log.warn(`[MCZ] Socket error event: ${safeStringify(err)}`);
    });

    this.socket.on('rispondo', (response) => {
      const raw = response && response.stringaRicevuta;
      if (!raw) {
        this.debugLog(`Empty rispondo: ${JSON.stringify(response)}`);
        return;
      }
      const parsed = parseTelemetry(raw);
      if (parsed.ignored) {
        this.debugLog(`Ignored non-telemetry response: ${raw} (${parsed.reason})`);
        return;
      }
      this.lastState = parsed;
      this.debugLog(`Raw telemetry: ${raw}`);
      this.debugLog(`Telemetry: ${JSON.stringify(parsed)}`);
      this.emit('state', parsed);
    });
  }

  disconnect() {
    clearInterval(this.pollTimer);
    this.pollTimer = null;
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.disconnect();
      this.socket = null;
    }
  }

  requestInfo() {
    this._emitRequest('C|RecuperoInfo');
  }

  setPower(on) {
    const cmd = buildCommandString('Power', on ? 1 : 0);
    this._emitRequest(cmd);
  }

  setTargetTemperature(value) {
    const cmd = buildCommandString('Temperature', value);
    this._emitRequest(cmd);
  }

  setPowerLevel(value) {
    const cmd = buildCommandString('Power_Level', value);
    this._emitRequest(cmd);
  }

  setAmbientFan(value) {
    const cmd = buildCommandString('Fan_State', value);
    this._emitRequest(cmd);
  }

  setDuctedFan(which, value) {
    const cmd = buildCommandString(which === 1 ? 'DuctedFan1' : 'DuctedFan2', value);
    this._emitRequest(cmd);
  }

  setEcoMode(on) {
    const cmd = buildCommandString('Eco_Mode', on ? 1 : 0);
    this._emitRequest(cmd);
  }

  setAutomaticMode(on) {
    const cmd = buildCommandString('Control_Mode', on ? 1 : 0);
    this._emitRequest(cmd);
  }

  setActiveMode(on) {
    const cmd = buildCommandString('Active_Mode', on ? 1 : 0);
    this._emitRequest(cmd);
  }

  setSilentMode(on) {
    const cmd = buildCommandString('Silent_Mode', on ? 1 : 0);
    this._emitRequest(cmd);
  }

  resetAlarm() {
    const cmd = buildCommandString('Reset_Alarm', 255);
    this._emitRequest(cmd);
  }

  sendRaw(command) {
    this._emitRequest(command);
  }

  debugLog(message) {
    if (!this.debug) return;
    // Homebridge hides log.debug in many setups; use info for test builds.
    this.log.info(`[MCZ][debug] ${message}`);
  }

  _emitRequest(request) {
    if (!request) return;
    if (!this.socket || !this.socket.connected) {
      this.log.warn(`[MCZ] Cannot send while disconnected: ${request}`);
      return;
    }
    this.debugLog(`Sending: ${request}`);
    this.socket.emit('chiedo', {
      serialNumber: this.serialNumber,
      macAddress: this.macAddress,
      tipoChiamata: 1,
      richiesta: request
    });
  }
}


function safeStringify(value) {
  try {
    if (value instanceof Error) {
      return JSON.stringify({ name: value.name, message: value.message, stack: value.stack });
    }
    return JSON.stringify(value);
  } catch (err) {
    return String(value);
  }
}

module.exports = { MczClient };

