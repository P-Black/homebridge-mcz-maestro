'use strict';

const { MczClient } = require('./lib/mcz-client');

const PLATFORM_NAME = 'MCZMaestro';
const PLUGIN_NAME = 'homebridge-mcz-maestro';

module.exports = (api) => {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, MCZMaestroPlatform);
};

class MCZMaestroPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;
    this.accessories = [];
    this.deviceControllers = [];

    if (!this.config.stoves || !Array.isArray(this.config.stoves)) {
      this.log.warn('[MCZ] No stoves configured. Add platform config with a stoves array.');
      return;
    }

    api.on('didFinishLaunching', () => this.discoverDevices());
    api.on('shutdown', () => {
      for (const controller of this.deviceControllers) {
        try {
          if (controller && controller.client && controller.client.disconnect) {
            controller.client.disconnect();
          }
        } catch (_) {}
      }
    });
  }

  configureAccessory(accessory) {
    this.accessories.push(accessory);
  }

  discoverDevices() {
    const configured = new Set();
    for (const stove of this.config.stoves) {
      const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:${stove.serialNumber}`);
      configured.add(uuid);
      let accessory = this.accessories.find(a => a.UUID === uuid);
      if (!accessory) {
        accessory = new this.api.platformAccessory(stove.name || `MCZ ${stove.serialNumber}`, uuid);
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      }
      this.deviceControllers.push(new MCZStoveAccessory(this, accessory, stove));
    }

    const stale = this.accessories.filter(a => !configured.has(a.UUID));
    if (stale.length) this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
  }
}

class MCZStoveAccessory {
  constructor(platform, accessory, config) {
    this.platform = platform;
    this.accessory = accessory;
    this.config = config;
    this.log = platform.log;
    this.Service = platform.Service;
    this.Characteristic = platform.Characteristic;
    this.state = {};
    this.lastLoggedSummary = '';

    this.name = config.name || 'MCZ Maestro';
    this.debug = typeof config.debug === 'boolean' ? config.debug : !!this.platform.config.debug;
    this.features = this.resolveFeatures(config);

    accessory.getService(this.Service.AccessoryInformation)
      .setCharacteristic(this.Characteristic.Manufacturer, 'MCZ')
      .setCharacteristic(this.Characteristic.Model, config.model || 'Maestro pellet stove')
      .setCharacteristic(this.Characteristic.SerialNumber, config.serialNumber || 'unknown')
      .setCharacteristic(this.Characteristic.FirmwareRevision, 'MCZ Cloud API');

    this.thermostat = accessory.getService(this.Service.Thermostat) || accessory.addService(this.Service.Thermostat, this.features.labels.thermostat || `${this.name} Thermostat`, 'thermostat');
    this.setServiceName(this.thermostat, this.features.labels.thermostat || `${this.name} Thermostat`);
    this.safeOptional(this.thermostat, this.Characteristic.StatusFault);
    this.thermostat.getCharacteristic(this.Characteristic.CurrentHeatingCoolingState)
      .onGet(() => this.getCurrentHeatingCoolingState());
    this.thermostat.getCharacteristic(this.Characteristic.TargetHeatingCoolingState)
      .setProps({ validValues: [this.Characteristic.TargetHeatingCoolingState.OFF, this.Characteristic.TargetHeatingCoolingState.HEAT] })
      .onGet(() => this.getTargetHeatingCoolingState())
      .onSet(value => this.setTargetHeatingCoolingState(value));
    this.thermostat.getCharacteristic(this.Characteristic.CurrentTemperature)
      .setProps({ minValue: -20, maxValue: config.maxCurrentTemperature || 130, minStep: 0.1 })
      .onGet(() => this.state.currentTemperature ?? 0);
    this.thermostat.getCharacteristic(this.Characteristic.TargetTemperature)
      .setProps({ minValue: config.minTemperature || 5, maxValue: config.maxTemperature || 35, minStep: 0.5 })
      .onGet(() => this.state.targetTemperature ?? (config.defaultTargetTemperature || 20))
      .onSet(value => this.setTargetTemperature(value));
    this.thermostat.getCharacteristic(this.Characteristic.TemperatureDisplayUnits)
      .onGet(() => this.Characteristic.TemperatureDisplayUnits.CELSIUS);

    this.powerSwitch = this.getSwitch(this.features.labels.power || `${this.name} Betrieb`, 'power-switch');
    this.powerSwitch.getCharacteristic(this.Characteristic.On)
      .onGet(() => this.getTargetHeatingCoolingState() === this.Characteristic.TargetHeatingCoolingState.HEAT)
      .onSet(value => this.setPowerSwitch(value));

    if (this.features.eco) {
      this.ecoSwitch = this.getSwitch(this.features.labels.eco || 'Eco Stop', 'eco-switch');
      this.ecoSwitch.getCharacteristic(this.Characteristic.On)
        .onGet(() => !!this.state.eco)
        .onSet(value => this.setEcoMode(value));
    } else {
      this.removeServiceById(this.Service.Switch, 'eco-switch');
    }

    if (this.features.automaticMode) {
      this.automaticModeSwitch = this.getSwitch(this.features.labels.automaticMode || 'Automatik', 'automatic-mode-switch');
      this.automaticModeSwitch.getCharacteristic(this.Characteristic.On)
        .onGet(() => this.isAutomaticMode())
        .onSet(value => this.setAutomaticMode(value));
    } else {
      this.removeServiceById(this.Service.Switch, 'automatic-mode-switch');
    }

    if (this.features.silent) {
      this.silentSwitch = this.getSwitch(this.features.labels.silent || 'Tilda Silent', 'silent-switch');
      this.silentSwitch.getCharacteristic(this.Characteristic.On)
        .onGet(() => !!this.state.silent)
        .onSet(value => this.setSilentMode(value));
    } else {
      this.removeServiceById(this.Service.Switch, 'silent-switch');
    }

    if (this.features.alarmReset) {
      this.resetAlarmSwitch = this.getSwitch(this.features.labels.alarmReset || 'Tilda Alarm Reset', 'alarm-reset');
      this.resetAlarmSwitch.getCharacteristic(this.Characteristic.On)
        .onGet(() => false)
        .onSet(value => this.resetAlarm(value));
    } else {
      this.removeServiceById(this.Service.Switch, 'alarm-reset');
    }

    if (this.features.powerLevel) {
      this.powerLevelFan = this.getFan(this.features.labels.powerLevel || 'Tilda Leistung', 'power-level');
      this.powerLevelFan.getCharacteristic(this.Characteristic.Active)
        .onGet(() => this.state.active ? this.Characteristic.Active.ACTIVE : this.Characteristic.Active.INACTIVE)
        .onSet(value => this.setPowerSwitch(value === this.Characteristic.Active.ACTIVE));
      this.powerLevelFan.getCharacteristic(this.Characteristic.RotationSpeed)
        .setProps({ minValue: 20, maxValue: 100, minStep: 20 })
        .onGet(() => this.powerLevelToRotationSpeed(this.state.powerLevel))
        .onSet(value => this.setPowerLevelFromRotationSpeed(value));
    } else {
      this.removeServiceById(this.Service.Fanv2, 'power-level');
    }

    if (this.features.ambientFan) {
      this.ambientFan = this.getFan(this.features.labels.ambientFan || 'Tilda Raumluefter', 'ambient-fan');
      this.ambientFan.getCharacteristic(this.Characteristic.Active)
        .onGet(() => this.fanStringToActive(this.state.fanAmbient))
        .onSet(value => this.setAmbientFanActive(value));
      this.ambientFan.getCharacteristic(this.Characteristic.RotationSpeed)
        .setProps({ minValue: 0, maxValue: 100, minStep: 20 })
        .onGet(() => this.fanStringToRotationSpeed(this.state.fanAmbient))
        .onSet(value => this.setAmbientFanFromRotationSpeed(value));
    } else {
      this.removeServiceById(this.Service.Fanv2, 'ambient-fan');
    }

    if (this.features.ambientFanAuto) {
      this.ambientFanAutoSwitch = this.getSwitch(this.features.labels.ambientFanAuto || 'Raumluefter Auto', 'ambient-fan-auto');
      this.ambientFanAutoSwitch.getCharacteristic(this.Characteristic.On)
        .onGet(() => this.fanStringIsAutomatic(this.state.fanAmbient))
        .onSet(value => this.setAmbientFanAuto(value));
    } else {
      this.removeServiceById(this.Service.Switch, 'ambient-fan-auto');
    }

    if (this.features.ductedFan1) {
      this.ductedFan1 = this.getFan(this.features.labels.ductedFan1 || 'Tilda Kanalluefter', 'ducted-fan-1');
      this.ductedFan1.getCharacteristic(this.Characteristic.Active)
        .onGet(() => this.fanStringToActive(this.state.fanDucted1))
        .onSet(value => this.setDuctedFanActive(1, value));
      this.ductedFan1.getCharacteristic(this.Characteristic.RotationSpeed)
        .setProps({ minValue: 0, maxValue: 100, minStep: 20 })
        .onGet(() => this.fanStringToRotationSpeed(this.state.fanDucted1))
        .onSet(value => this.setDuctedFanFromRotationSpeed(1, value));
    } else {
      this.removeServiceById(this.Service.Fanv2, 'ducted-fan-1');
    }

    if (this.features.ductedFan1Auto) {
      this.ductedFan1AutoSwitch = this.getSwitch(this.features.labels.ductedFan1Auto || 'Comfort Air Auto', 'ducted-fan-1-auto');
      this.ductedFan1AutoSwitch.getCharacteristic(this.Characteristic.On)
        .onGet(() => this.fanStringIsAutomatic(this.state.fanDucted1))
        .onSet(value => this.setDuctedFanAuto(1, value));
    } else {
      this.removeServiceById(this.Service.Switch, 'ducted-fan-1-auto');
    }

    if (this.features.ductedFan2) {
      this.ductedFan2 = this.getFan(this.features.labels.ductedFan2 || 'Tilda Kanalluefter 2', 'ducted-fan-2');
      this.ductedFan2.getCharacteristic(this.Characteristic.Active)
        .onGet(() => this.fanStringToActive(this.state.fanDucted2))
        .onSet(value => this.setDuctedFanActive(2, value));
      this.ductedFan2.getCharacteristic(this.Characteristic.RotationSpeed)
        .setProps({ minValue: 0, maxValue: 100, minStep: 20 })
        .onGet(() => this.fanStringToRotationSpeed(this.state.fanDucted2))
        .onSet(value => this.setDuctedFanFromRotationSpeed(2, value));
    } else {
      this.removeServiceById(this.Service.Fanv2, 'ducted-fan-2');
    }

    if (this.features.activeSensor) {
      this.activeSensor = accessory.getServiceById(this.Service.OccupancySensor, 'active-sensor') || accessory.addService(this.Service.OccupancySensor, this.features.labels.activeSensor || `${this.name} Aktiv`, 'active-sensor');
      this.setServiceName(this.activeSensor, this.features.labels.activeSensor || `${this.name} Aktiv`);
      this.activeSensor.getCharacteristic(this.Characteristic.OccupancyDetected)
        .onGet(() => this.state.active ? this.Characteristic.OccupancyDetected.OCCUPANCY_DETECTED : this.Characteristic.OccupancyDetected.OCCUPANCY_NOT_DETECTED);
    } else {
      this.removeServiceById(this.Service.OccupancySensor, 'active-sensor');
    }

    if (this.features.errorSensor) {
      this.errorSensor = accessory.getServiceById(this.Service.ContactSensor, 'error-sensor') || accessory.addService(this.Service.ContactSensor, this.features.labels.errorSensor || `${this.name} Stoerung`, 'error-sensor');
      this.setServiceName(this.errorSensor, this.features.labels.errorSensor || `${this.name} Stoerung`);
      this.errorSensor.getCharacteristic(this.Characteristic.ContactSensorState)
        .onGet(() => this.state.inError ? this.Characteristic.ContactSensorState.CONTACT_NOT_DETECTED : this.Characteristic.ContactSensorState.CONTACT_DETECTED);
    } else {
      this.removeServiceById(this.Service.ContactSensor, 'error-sensor');
    }

    this.client = new MczClient(this.log, {
      server: config.server || this.platform.config.server || 'http://app.mcz.it:9000',
      serialNumber: config.serialNumber,
      macAddress: config.macAddress,
      pollInterval: config.pollInterval || this.platform.config.pollInterval || 30,
      timeout: config.timeout || this.platform.config.timeout || 10000,
      debug: this.debug
    });

    // IMPORTANT: never store runtime objects such as Socket.IO clients in accessory.context.
    // Homebridge serializes context into cachedAccessories; storing the socket creates
    // a circular JSON structure and prevents cache persistence.
    accessory.context.mcz = {
      serialNumber: config.serialNumber || '',
      macAddress: config.macAddress || '',
      model: config.model || '',
      name: this.name
    };

    this.client.on('state', state => this.updateFromState(state));
    this.client.on('error', err => this.log.warn(`[MCZ] ${this.name}: ${err.message}`));
    this.client.connect();
  }

  safeOptional(service, characteristic) {
    try {
      if (!service.testCharacteristic || !service.testCharacteristic(characteristic)) {
        service.addOptionalCharacteristic(characteristic);
      }
    } catch (_) {}
  }

  setServiceName(service, name) {
    if (!service || !name) return;
    try { service.setCharacteristic(this.Characteristic.Name, name); } catch (_) {}
    try {
      if (this.Characteristic.ConfiguredName) {
        if (service.testCharacteristic && !service.testCharacteristic(this.Characteristic.ConfiguredName)) {
          service.addOptionalCharacteristic(this.Characteristic.ConfiguredName);
        }
        service.updateCharacteristic(this.Characteristic.ConfiguredName, name);
      }
    } catch (_) {}
  }

  resolveFeatures(config) {
    const model = String(config.model || '').toLowerCase();
    const tildaDefaults = model.includes('tilda') || String(this.platform.config.name || '').toLowerCase().includes('tilda');
    const defaults = tildaDefaults ? {
      eco: true,
      automaticMode: true,
      silent: true,
      ambientFan: true,
      ambientFanAuto: true,
      ductedFan1: true,
      ductedFan1Auto: true,
      ductedFan2: false,
      powerLevel: true,
      alarmReset: false,
      activeSensor: false,
      errorSensor: false,
    } : {
      eco: true,
      automaticMode: true,
      silent: true,
      ambientFan: true,
      ambientFanAuto: true,
      ductedFan1: true,
      ductedFan1Auto: true,
      ductedFan2: false,
      powerLevel: true,
      alarmReset: false,
      activeSensor: false,
      errorSensor: false,
    };
    const supplied = config.features || {};
    // Keep HomeKit service names short. The accessory/child bridge already identifies the stove.
    const labels = Object.assign({
      thermostat: 'Heizung',
      power: 'Betrieb',
      eco: 'Eco Stop',
      automaticMode: 'Automatik',
      silent: 'Silent',
      ambientFan: 'Raumluefter',
      ambientFanAuto: 'Raumluefter Auto',
      ductedFan1: 'Comfort Air',
      ductedFan1Auto: 'Comfort Air Auto',
      ductedFan2: 'Comfort Air 2',
      powerLevel: 'Leistung',
      alarmReset: 'Alarm Reset',
      activeSensor: 'Status',
      errorSensor: 'Stoerung',
    }, supplied.labels || {});
    return Object.assign({}, defaults, supplied, { labels });
  }

  removeServiceById(serviceType, subtype) {
    try {
      const service = this.accessory.getServiceById(serviceType, subtype);
      if (service) {
        this.accessory.removeService(service);
        this.log.info(`[MCZ] ${this.name}: removed disabled HomeKit service ${subtype}`);
      }
    } catch (err) {
      this.log.warn(`[MCZ] ${this.name}: could not remove service ${subtype}: ${err.message}`);
    }
  }

  getSwitch(name, subtype) {
    const service = this.accessory.getServiceById(this.Service.Switch, subtype) || this.accessory.addService(this.Service.Switch, name, subtype);
    this.setServiceName(service, name);
    return service;
  }

  getFan(name, subtype) {
    const service = this.accessory.getServiceById(this.Service.Fanv2, subtype) || this.accessory.addService(this.Service.Fanv2, name, subtype);
    this.setServiceName(service, name);
    return service;
  }

  getCurrentHeatingCoolingState() {
    if (this.state.inError) return this.Characteristic.CurrentHeatingCoolingState.OFF;
    if (this.state.active) return this.Characteristic.CurrentHeatingCoolingState.HEAT;
    return this.Characteristic.CurrentHeatingCoolingState.OFF;
  }

  getTargetHeatingCoolingState() {
    return this.state.active ? this.Characteristic.TargetHeatingCoolingState.HEAT : this.Characteristic.TargetHeatingCoolingState.OFF;
  }

  setTargetHeatingCoolingState(value) {
    const on = value === this.Characteristic.TargetHeatingCoolingState.HEAT;
    this.client.setPower(on);
    this.state.active = on;
    this.updatePowerCharacteristics();
  }

  setPowerSwitch(value) {
    const on = !!value;
    this.client.setPower(on);
    this.state.active = on;
    this.updatePowerCharacteristics();
  }

  setTargetTemperature(value) {
    this.client.setTargetTemperature(value);
    this.state.targetTemperature = Number(value);
    this.thermostat.updateCharacteristic(this.Characteristic.TargetTemperature, Number(value));
  }

  setEcoMode(value) {
    const on = !!value;
    this.client.setEcoMode(on);
    this.state.eco = on;
    if (this.ecoSwitch) this.ecoSwitch.updateCharacteristic(this.Characteristic.On, on);
  }

  setAutomaticMode(value) {
    const on = !!value;
    this.client.setAutomaticMode(on);
    this.state.automaticMode = on;
    if (this.automaticModeSwitch) this.automaticModeSwitch.updateCharacteristic(this.Characteristic.On, on);
  }

  isAutomaticMode() {
    if (typeof this.state.automaticMode === 'boolean') return this.state.automaticMode;
    const stateName = String(this.state.state || '');
    if (/^Power\s+\d+$/i.test(stateName)) return false;
    return true;
  }

  setSilentMode(value) {
    const on = !!value;
    this.client.setSilentMode(on);
    this.state.silent = on;
    if (this.silentSwitch) this.silentSwitch.updateCharacteristic(this.Characteristic.On, on);
  }

  resetAlarm(value) {
    if (!value) return;
    this.client.resetAlarm();
    if (this.resetAlarmSwitch) setTimeout(() => this.resetAlarmSwitch.updateCharacteristic(this.Characteristic.On, false), 800);
  }

  setPowerLevelFromRotationSpeed(value) {
    const level = this.rotationSpeedToLevel(value, 1);
    this.client.setPowerLevel(level);
    this.state.powerLevel = level;
    if (this.powerLevelFan) this.powerLevelFan.updateCharacteristic(this.Characteristic.RotationSpeed, this.powerLevelToRotationSpeed(level));
  }

  setAmbientFanActive(value) {
    const level = value === this.Characteristic.Active.ACTIVE ? this.fanStringToLevel(this.state.fanAmbient, 1) : 0;
    this.client.setAmbientFan(level);
    this.state.fanAmbient = level > 0 ? `Level ${level}` : 'Disabled';
    if (this.ambientFan) this.ambientFan.updateCharacteristic(this.Characteristic.RotationSpeed, this.fanStringToRotationSpeed(this.state.fanAmbient));
  }

  setAmbientFanFromRotationSpeed(value) {
    const level = this.rotationSpeedToLevel(value, 0);
    this.client.setAmbientFan(level);
    this.state.fanAmbient = level > 0 ? `Level ${level}` : 'Disabled';
    if (this.ambientFan) this.ambientFan.updateCharacteristic(this.Characteristic.Active, this.fanStringToActive(this.state.fanAmbient));
    if (this.ambientFanAutoSwitch) this.ambientFanAutoSwitch.updateCharacteristic(this.Characteristic.On, false);
  }

  setAmbientFanAuto(value) {
    const on = !!value;
    const level = on ? 6 : this.fanStringToLevel(this.state.fanAmbient, 1);
    this.client.setAmbientFan(level);
    this.state.fanAmbient = on ? 'Automatic' : `Level ${level}`;
    if (this.ambientFanAutoSwitch) this.ambientFanAutoSwitch.updateCharacteristic(this.Characteristic.On, on);
    if (this.ambientFan) {
      this.ambientFan.updateCharacteristic(this.Characteristic.Active, this.fanStringToActive(this.state.fanAmbient));
      this.ambientFan.updateCharacteristic(this.Characteristic.RotationSpeed, this.fanStringToRotationSpeed(this.state.fanAmbient));
    }
  }

  setDuctedFanActive(which, value) {
    const key = which === 1 ? 'fanDucted1' : 'fanDucted2';
    const level = value === this.Characteristic.Active.ACTIVE ? this.fanStringToLevel(this.state[key], 1) : 0;
    this.client.setDuctedFan(which, level);
    this.state[key] = level > 0 ? `Level ${level}` : 'Disabled';
    const fan = which === 1 ? this.ductedFan1 : this.ductedFan2;
    fan.updateCharacteristic(this.Characteristic.RotationSpeed, this.fanStringToRotationSpeed(this.state[key]));
  }

  setDuctedFanFromRotationSpeed(which, value) {
    const key = which === 1 ? 'fanDucted1' : 'fanDucted2';
    const level = this.rotationSpeedToLevel(value, 0);
    this.client.setDuctedFan(which, level);
    this.state[key] = level > 0 ? `Level ${level}` : 'Disabled';
    const fan = which === 1 ? this.ductedFan1 : this.ductedFan2;
    fan.updateCharacteristic(this.Characteristic.Active, this.fanStringToActive(this.state[key]));
    const autoSwitch = which === 1 ? this.ductedFan1AutoSwitch : null;
    if (autoSwitch) autoSwitch.updateCharacteristic(this.Characteristic.On, false);
  }

  setDuctedFanAuto(which, value) {
    const key = which === 1 ? 'fanDucted1' : 'fanDucted2';
    const on = !!value;
    const level = on ? 6 : this.fanStringToLevel(this.state[key], 1);
    this.client.setDuctedFan(which, level);
    this.state[key] = on ? 'Automatic' : `Level ${level}`;
    const fan = which === 1 ? this.ductedFan1 : this.ductedFan2;
    const autoSwitch = which === 1 ? this.ductedFan1AutoSwitch : null;
    if (autoSwitch) autoSwitch.updateCharacteristic(this.Characteristic.On, on);
    if (fan) {
      fan.updateCharacteristic(this.Characteristic.Active, this.fanStringToActive(this.state[key]));
      fan.updateCharacteristic(this.Characteristic.RotationSpeed, this.fanStringToRotationSpeed(this.state[key]));
    }
  }

  updatePowerCharacteristics() {
    const c = this.Characteristic;
    this.thermostat.updateCharacteristic(c.CurrentHeatingCoolingState, this.getCurrentHeatingCoolingState());
    this.thermostat.updateCharacteristic(c.TargetHeatingCoolingState, this.getTargetHeatingCoolingState());
    this.powerSwitch.updateCharacteristic(c.On, !!this.state.active);
    if (this.powerLevelFan) this.powerLevelFan.updateCharacteristic(c.Active, this.state.active ? c.Active.ACTIVE : c.Active.INACTIVE);
  }

  powerLevelToRotationSpeed(level) {
    if (!level || level < 1) return 20;
    return Math.max(20, Math.min(100, level * 20));
  }

  fanStringToActive(value) {
    return value && value !== 'Disabled' ? this.Characteristic.Active.ACTIVE : this.Characteristic.Active.INACTIVE;
  }

  fanStringIsAutomatic(value) {
    return String(value || '').toLowerCase() === 'automatic';
  }

  fanStringToRotationSpeed(value) {
    if (this.fanStringIsAutomatic(value)) return 100;
    const match = String(value || '').match(/Level\s+(\d+)/i);
    if (!match) return 0;
    return Math.max(0, Math.min(100, Number(match[1]) * 20));
  }

  fanStringToLevel(value, fallback) {
    const match = String(value || '').match(/Level\s+(\d+)/i);
    if (!match) return fallback;
    return Math.max(0, Math.min(5, Number(match[1])));
  }

  rotationSpeedToLevel(value, minimum) {
    const speed = Number(value);
    if (!Number.isFinite(speed) || speed <= 0) return minimum;
    return Math.max(minimum, Math.min(5, Math.round(speed / 20)));
  }


  localizedStateName(state) {
    const map = {
      'Off': 'Aus',
      'Cold/Hot Control': 'Zuendung',
      'Cold Cleaning': 'Reinigung',
      'Cold Pellet Load': 'Pelletfoerderung',
      'Shutting Down': 'Abschalten',
      'On': 'Betrieb',
      'Standby': 'Bereitschaft',
      'Auto Eco': 'Auto Eco',
      'Cooling': 'Abkuehlen'
    };
    return map[state] || state;
  }

  updateFromState(state) {
    if (state.ignored) return;
    this.state = Object.assign({}, this.state, state);
    const c = this.Characteristic;

    this.updatePowerCharacteristics();
    if (typeof state.currentTemperature === 'number') this.thermostat.updateCharacteristic(c.CurrentTemperature, state.currentTemperature);
    if (typeof state.targetTemperature === 'number') this.thermostat.updateCharacteristic(c.TargetTemperature, state.targetTemperature);
    this.thermostat.updateCharacteristic(c.StatusFault, state.inError ? c.StatusFault.GENERAL_FAULT : c.StatusFault.NO_FAULT);

    if (this.ecoSwitch) this.ecoSwitch.updateCharacteristic(c.On, !!state.eco);
    if (this.automaticModeSwitch) this.automaticModeSwitch.updateCharacteristic(c.On, this.isAutomaticMode());
    if (this.silentSwitch) this.silentSwitch.updateCharacteristic(c.On, !!state.silent);
    if (this.powerLevelFan) {
      if (typeof state.powerLevel === 'number') this.powerLevelFan.updateCharacteristic(c.RotationSpeed, this.powerLevelToRotationSpeed(state.powerLevel));
      this.powerLevelFan.updateCharacteristic(c.Active, state.active ? c.Active.ACTIVE : c.Active.INACTIVE);
    }
    if (this.ambientFan) {
      this.ambientFan.updateCharacteristic(c.Active, this.fanStringToActive(state.fanAmbient));
      this.ambientFan.updateCharacteristic(c.RotationSpeed, this.fanStringToRotationSpeed(state.fanAmbient));
    }
    if (this.ambientFanAutoSwitch) this.ambientFanAutoSwitch.updateCharacteristic(c.On, this.fanStringIsAutomatic(state.fanAmbient));
    if (this.ductedFan1) {
      this.ductedFan1.updateCharacteristic(c.Active, this.fanStringToActive(state.fanDucted1));
      this.ductedFan1.updateCharacteristic(c.RotationSpeed, this.fanStringToRotationSpeed(state.fanDucted1));
    }
    if (this.ductedFan1AutoSwitch) this.ductedFan1AutoSwitch.updateCharacteristic(c.On, this.fanStringIsAutomatic(state.fanDucted1));
    if (this.ductedFan2) {
      this.ductedFan2.updateCharacteristic(c.Active, this.fanStringToActive(state.fanDucted2));
      this.ductedFan2.updateCharacteristic(c.RotationSpeed, this.fanStringToRotationSpeed(state.fanDucted2));
    }
    if (this.activeSensor) this.activeSensor.updateCharacteristic(c.OccupancyDetected, state.active ? c.OccupancyDetected.OCCUPANCY_DETECTED : c.OccupancyDetected.OCCUPANCY_NOT_DETECTED);
    if (this.errorSensor) this.errorSensor.updateCharacteristic(c.ContactSensorState, state.inError ? c.ContactSensorState.CONTACT_NOT_DETECTED : c.ContactSensorState.CONTACT_DETECTED);

    const summary = `${state.state}|${state.currentTemperature}|${state.targetTemperature}|${state.powerLevel}|${state.eco}|${this.isAutomaticMode()}|${state.silent}|${state.fanAmbient}|${state.fanDucted1}|${state.fanDucted2}`;
    if (state.inError) {
      this.log.warn(`[MCZ] ${this.name}: ${this.localizedStateName(state.state)}; current=${state.currentTemperature}; target=${state.targetTemperature}`);
    } else if (this.debug || summary !== this.lastLoggedSummary) {
      this.log.info(`[MCZ] ${this.name}: ${this.localizedStateName(state.state)}; current=${state.currentTemperature}; target=${state.targetTemperature}; mode=${this.isAutomaticMode() ? 'Automatik' : 'Manuell'}; power=${state.powerLevel}; fan=${state.fanAmbient}; duct1=${state.fanDucted1}; duct2=${state.fanDucted2}; eco=${state.eco}; silent=${state.silent}`);
      this.lastLoggedSummary = summary;
    }
  }
}
