# Changelog

## 0.3.0

### Added

- Public beta release package metadata for npm.
- Automatic/manual operating mode switch.
- Eco Stop switch.
- Silent mode switch.
- Manual power level 1-5.
- Ambient fan and Comfort Air fan with 5-level mapping.
- Separate automatic-mode switches for both fans.
- Short HomeKit service names for easier Apple Home display.
- German state names in regular logs.

### Fixed

- Prevented Socket.IO runtime objects from being stored in Homebridge accessory context.
- Fixed circular JSON cache serialization issue.
- Removed generic contact/status sensor by default.
- Improved HomeKit cache safety and stale-service removal.

### Known limitations

- Alarm/fault-code decoding is intentionally disabled until real alarm telemetry samples are available.
