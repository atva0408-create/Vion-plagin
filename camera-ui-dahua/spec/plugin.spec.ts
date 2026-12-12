import { API_EVENT, BasePlugin } from '@camera.ui/sdk';
import { flow } from '../../packages/camera-link/spec/flow.js';

await flow('Dahua', BasePlugin, API_EVENT);
