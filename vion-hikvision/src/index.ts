import { API_EVENT, BasePlugin } from '@camera.ui/sdk';

import { cameraPlugin } from '../../packages/camera-link/plugin.js';
import { countries } from './countries.js';

const plugin = cameraPlugin('Hikvision', BasePlugin, API_EVENT, undefined, countries);
export default plugin;
