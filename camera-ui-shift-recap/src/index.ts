import { ServicePlugin } from '@camera.ui/sdk';
import type { AssistantToolContext, AssistantToolProvider, AssistantToolResult, AssistantToolSpec, JsonSchema } from '@camera.ui/sdk';
import { ShiftReview, TOOL } from './review.js';
import type { Recorder } from './review.js';

interface Values { duration: string }

export default class ShiftRecap extends ServicePlugin<Values> implements AssistantToolProvider {
  private readonly review = new ShiftReview(async () => {
    const nvr = await this.api.coreManager.connectToPlugin('@vionvision/camera-ui-nvr') as Partial<Recorder> | undefined;
    return typeof nvr?.callAssistantTool === 'function' ? nvr as Recorder : undefined;
  });

  public get storageSchema(): JsonSchema[] {
    return [{
      key: 'duration',
      type: 'string',
      title: 'Maximum video length',
      description: 'Ask Nika for a shift recap with the camera, start date and hours. Requires VION NVR. No scheduled playback.',
      enum: ['30', '60', '120'],
      enumLabels: { 30: '30 seconds', 60: '1 minute', 120: '2 minutes' },
      defaultValue: '60',
      store: true,
    }];
  }

  public assistantTools(): AssistantToolSpec[] {
    return [TOOL];
  }

  public callAssistantTool(name: string, input: Record<string, unknown>, ctx: AssistantToolContext): Promise<AssistantToolResult> {
    const saved = this.storage.values.duration;
    const duration = saved === '30' || saved === '120' ? Number(saved) : 60;
    return this.review.run(name, input, ctx, duration);
  }
}
