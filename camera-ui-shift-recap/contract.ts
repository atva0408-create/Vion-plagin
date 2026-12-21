import { PluginInterface, PluginRole } from '@camera.ui/sdk';
import type { PluginContract } from '@camera.ui/sdk';

export const contract: PluginContract = {
  name: 'VION Shift Recap',
  role: PluginRole.Service,
  provides: [],
  consumes: [],
  interfaces: [PluginInterface.AssistantTools],
  capabilities: [],
};

export default contract;
