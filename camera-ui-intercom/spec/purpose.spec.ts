// NIKA's plugin tells what a request to her model is for by the intercom's own prompts (camera-ui-nika/src/door.ts
// purposeOf): she applies her door rule to the agent's turns only, never to the owner's words or the owners' summary.
// These are the real prompts, so a change of their wording that would hide what they are for is red here.
// Run: npx tsx spec/purpose.spec.ts
import assert from 'node:assert/strict';

import { runTests, test } from '../../packages/vion-speech/spec/helpers.js';
import { purposeOf } from '../../camera-ui-nika/src/door.js';
import { summarizeVisit } from '../src/agent/summary.js';
import { systemPrompt } from '../src/agent/turn.js';

import type { AssistantAskRequest as AskRequest } from '@camera.ui/sdk';

const asSystem = (system: string | string[] | undefined) => ({ system: Array.isArray(system) ? system : [system ?? ''] });

test("the agent's turn reads as the door's, in every language and with a name of its own", () => {
  for (const language of ['ru', 'en', 'de'] as const) {
    assert.equal(purposeOf(asSystem(systemPrompt(language, undefined))), 'door', language);
    assert.equal(purposeOf(asSystem(systemPrompt(language, 'Ника'))), 'door', `${language}, named`);
  }
});

test("the owners' summary of a visit reads as the summary", async () => {
  let asked: AskRequest | undefined;
  await summarizeVisit(
    async (request) => {
      asked = request;
      return { ok: false, reason: 'error', message: 'the test model answers nothing' };
    },
    {
      language: 'ru',
      panel: 'Калитка',
      transcript: [{ at: 0, from: 'visitor', text: 'Курьер, посылка' }],
      visitor: {},
      messages: [],
      outcome: 'agent',
      voicemail: false,
    },
  );
  assert.ok(asked, 'the model was asked');
  assert.equal(purposeOf(asSystem(asked.system)), 'summary');
});

void runTests();
