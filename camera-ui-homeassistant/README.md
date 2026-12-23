# VION Home

Connects VION with your smart home: VION Home, or any Home Assistant. The home is steered from VION, its sensors serve the cameras, and VION notifications go out through it.

## What it does

- Adds the page **VION Home** to the menu: screens of tiles with cameras, events, rooms, devices, scenes and the door. Everybody has their own screens; an administrator can share one with all
- Switches lights, sockets, blinds, climate, speakers, fans, vacuums, locks, gates and the alarm panel from those screens, runs scenes, scripts and buttons. What lets somebody in is asked once more
- Opens VION Home itself in a window of VION, whole or one of its pages as a tile: with your own account of VION Home, in the home network
- Shows a person only what an administrator opened to them (tab **Access**): the whole home, some rooms or single devices, to look at or to switch; locks, gates, sirens and the alarm are a permission of their own
- Lists the usable Home Assistant entities in the Discovered section of the Sensors page, with name, type and room; you add the ones you want
- Turns motion, occupancy, contact, doorbell, smoke, leak, gas, carbon monoxide and other supported entities into VION sensors you can assign to cameras as detection triggers
- Brings in locks, garage doors, alarm panels, switches, lights and sirens as controls: switching them in VION switches them in Home Assistant
- Offers the notify services of Home Assistant (companion app, Telegram and others) as notification targets under Settings > Notifications
- Keeps a sensor with its camera assignments when the entity is renamed in Home Assistant, and marks it as removed when the entity is deleted
- Never offers entities that VION itself passed on to Home Assistant

## What you need

- Either the code VION Home shows (tab **Connection**): the home then connects by itself, from another place too, and there is no address and no token to enter. The server must be linked to VION Cloud
- Or a long-lived access token, created in your VION Home or Home Assistant profile under Security
- Nothing to enter when VION runs as a Home Assistant add-on: the plugin connects by itself
- For pictures in notifications and for opening an event by tapping its notification: the VION integration for Home Assistant

## Settings

- **Connection**: the homes bound by a code, whether they are connected, binding and unbinding
- **Access**: who sees and switches what of the home; administrators have all of it
- **Address of the home**: the address of VION Home or Home Assistant including the port; left empty with a home bound by a code
- **Access Token**: the long-lived access token
- **Excluded Entities**: comma-separated entity IDs that should not be offered for adding
