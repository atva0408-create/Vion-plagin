## [1.2.0]

- The plugin is called VION Home: it connects VION with VION Home or any Home Assistant. Address, token, sensors and notifications stay as they were set
- The page VION Home of VION (in versions that have it): screens of tiles with the rooms, devices and scenes of the home next to the cameras, the events and the door; the state follows the home, a command is answered with the state after it
- The tab Access: administrators open to each user the whole home, some rooms or single devices, to look at or to switch; locks, gates, sirens and the alarm panel are allowed separately. Without a grant a user sees no device
- A refused access token is named as such in the log and on the page; before, it read like a home that does not answer
- VION Home itself opens in a window of VION, for administrators and for whom they allow it on the tab Access (in versions of VION that have the window)
- A VION Home bound to VION by a code connects by itself, in the same network or through VION Cloud from another place: no address and no token to enter. An address entered in the settings still comes first

## [1.1.4]

- A lock asked to be «locked» by the VION assistant is locked: any value but the number 0 unlocked it, and the assistant names the states locked and unlocked. A lock, a garage door and an alarm panel take the numbers of their states and the names VION shows (locked, unlocked; open, closed; armed_home, armed_away, armed_night, disarmed); a switch, a light and a siren take on and off, and «off» no longer turns them on. Any other value is refused
- A command the plugin did not carry out (a value it does not know, Home Assistant not connected or saying no) is reported to VION as failed, and the control keeps its state; before, VION and the assistant said it was done
- The entities of Home Assistant (the assistant's entities) are offered to the administrators of VION only, like the service call: a user who sees some cameras read through the assistant every entity of the house, its locks and alarm panel among them

## [1.1.3]

- The name is written VION

## [1.1.2]

- A notification Home Assistant could not deliver (the service gone, Home Assistant down, an error of its notify) is reported to VION as not delivered, so a route's fallback (Telegram, a station) fires; before, every notification counted as delivered

## [1.1.1]

- A call through the VION assistant acts only on the one entity the confirmation names: a call that also named an area, a device, a floor or a label (for example turning off one lamp "in the kitchen") would have acted on all of them, and is now refused

## [1.1.0]

### Added

- **The VION assistant** lists the entities of Home Assistant with their area and state and runs a scene, a script or an automation, switches a light or a switch, moves a cover or sets the climate ("turn on the evening scene"). Each call is confirmed in the chat and is for administrators only. Other domains (locks, the alarm panel, Home Assistant itself) stay closed unless added in the new setting Assistant Domains.

## [1.0.18]

- The description, settings and release notes of the plugin are now available in English, Russian and German and follow the language of the interface

## [1.0.17]

- Compatibility update for the current VION version

## [1.0.16]

- **Home Assistant entities show up for adding again.** A single device with numbers in its identifiers, or an entity whose name was just a number, made the whole search fail.

## [1.0.15]

- Compatibility update for the current VION version

## [1.0.14]

- Compatibility update for the current VION version

## [1.0.13]

- **Tapping a notification opens the event.** The Home Assistant app jumps to the VION panel, straight to the camera's timeline at the moment of the detection. Needs the VION integration for Home Assistant with its sidebar panel; without it the tap still only opens the app.

## [1.0.12]

**Requires VION 2.1.13 or newer.**

- **Added entities stay added across restarts of the plugin and of VION.** VION keeps the list now, so the plugin cannot lose it any more.
- **Renaming an entity in Home Assistant keeps the sensor**, with its camera assignments, automations and history.
- **Entities you delete in Home Assistant are marked as removed in VION.** They stay, with everything assigned to them, until you delete them on the Sensors page too.
- **Notification pictures show up on the phone.** Without remote access the picture could only be loaded inside the home network, so Home Assistant notifications usually arrived without an image. Pictures now load through Home Assistant itself. Needs the VION integration for Home Assistant 0.4.0.
- **One push per phone.** The plugin offered Home Assistant's catch-all notify service, the phone's own service and the phone's notify entity as three separate targets, so a notification arrived up to three times. Only real device targets are listed now. Follow-up pushes of the same event replace the notification instead of stacking, and silent updates stay silent.
- Once after this update: entities added with version 1.0.11 show up as discovered again and their old entries are marked as removed. Delete the old entries and add the entities once more.

## [1.0.11]

- Entities are imported by choice now. Instead of importing every entity it understands, the plugin lists them in the Discovered section of the Sensors page, with name, type and room. You pick what comes over, and deleting a sensor there stops its import for good. This also applies to entities imported by earlier versions: after the update they all show up as discovered again, so pick the ones you actually use. Their old entries are cleaned up automatically, so an entity you add again starts fresh, without its earlier camera assignments. Requires VION 2.1.11 or newer.

## [1.0.10]

- Compatibility update for the current VION version

## [1.0.8]

- The log message about imported entities now appears only at startup and when entities were actually added or removed, instead of repeating every few minutes
- Compatibility update for the current VION version

## [1.0.7]

- **Fixed the connection inside the Home Assistant add-on.** The add-on lacked the permission to access Home Assistant, so the automatic connection was always rejected with the message "rejected the access token". Update the VION add-on to 0.1.7, and the connection works without any configuration again.
- **A manually entered URL and token now take priority over the add-on connection.** Before, the automatic connection of the add-on always came first, so entering your own details had no effect.
- Compatibility update for the current VION version

## [1.0.6]

- **Notify entities work as notification targets.** Notify entities of Home Assistant now show up under Settings > Notifications. A target that could never deliver, because sending to it always failed with an error, no longer appears. These targets carry title and text only; Home Assistant does not accept a picture there.

## [1.0.5]

**Requires VION 2.1.3 or newer. If you use the VION integration in Home Assistant, update it as well.**

- **Imported sensors no longer flood Home Assistant with VION devices.** Imported sensors are no longer passed on to other systems by default and are marked with where they came from, so the VION integration and the MQTT connection never send them back to Home Assistant, even if you pass them on to other systems such as HomeKit. Existing imports are marked at the next start of the plugin; reload the VION integration in Home Assistant once to remove the surplus devices.

## [1.0.4]

- **Fixed an import loop with the MQTT connection of VION.** Sensors that VION passed on to Home Assistant could be imported right back, creating endless duplicates. New entities are now picked up only after a check that recognises the sensors VION itself passed on, and when that check cannot run, the import pauses instead of continuing unchecked.

## [1.0.3]

- Bug fixes

## [1.0.2]

- **Home Assistant notify services deliver VION notifications.** Under Settings > Notifications the plugin now offers every notify service Home Assistant knows (companion app, text-to-speech, Telegram and others) as a target. Pick a service, and VION alerts arrive on that channel with title, text and picture.

## [1.0.1]

- Minor fixes and improvements

## [1.0.0]

- First release
