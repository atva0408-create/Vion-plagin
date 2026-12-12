import { API_EVENT, BasePlugin } from '@camera.ui/sdk';

import { cameraPlugin } from '../../packages/camera-link/plugin.js';

const plugin = cameraPlugin('Dahua', BasePlugin, API_EVENT);
export default plugin;
